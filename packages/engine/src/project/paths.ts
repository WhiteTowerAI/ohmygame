// Where projects are: a folder with ohmygame.json, found from any folder inside it.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { PROJECT_SYMBOLS, PROJECT_TONES } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { cleanUserPath, expandTilde, isInsidePath, isWithinPath, nameProblem } from "../core/relative.ts";
import { keyedLock, parseJson, writeStoredAsync } from "../core/stored.ts";
import { PLUGIN_NAME } from "../plugins/manifest.ts";

export const PROJECT_FILE = "ohmygame.json";
/** What `init` writes: the file marks the folder; its fields are settings, each written when one is chosen. */
export const PROJECT_FILE_TEXT = "{}\n";
/** Maximum length of a project's display title (`title` in ohmygame.json). */
export const MAX_PROJECT_TITLE = 60;

/** Formats an initial ohmygame.json body; omits undefined entries so empty projects stay `{}`. */
export function projectFileText(fields: Record<string, unknown> = {}): string {
  const kept = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  return Object.keys(kept).length ? `${JSON.stringify(kept, null, 2)}\n` : PROJECT_FILE_TEXT;
}

/** Validates and normalizes a project's display title from ohmygame.json or `omg project title`. */
export function normalizeProjectTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const title = value.trim();
  return title && [...title].length <= MAX_PROJECT_TITLE && !/[\p{Cc}\p{Cf}]/u.test(title) ? title : undefined;
}

/** The human-facing title ohmygame.json names (`"title": "Orbit Drift"`), when set and valid. */
export async function chosenTitle(root: string, settings?: Record<string, unknown>): Promise<string | undefined> {
  return normalizeProjectTitle(settings ? settings.title : await projectSetting(root, "title"));
}

/** Resolves `cwd` to its canonical existing directory path, or throws `invalid_input`. */
export async function existingDirectory(cwd: string): Promise<string> {
  const target = expandTilde(cleanUserPath(cwd));
  const start = await realpath(target).catch(() => {
    throw new EngineError("invalid_input", `No such folder: ${cwd}`);
  });
  if (!(await stat(start).catch(() => undefined))?.isDirectory()) {
    throw new EngineError("invalid_input", `${cwd} is not a folder.`);
  }
  return start;
}

/** Walks up from an already-validated canonical directory to the nearest folder with ohmygame.json, if any. */
export function findProjectFrom(start: string): string | undefined {
  for (let folder = start; ; folder = path.dirname(folder)) {
    if (existsSync(path.join(folder, PROJECT_FILE))) return folder;
    if (path.dirname(folder) === folder) return undefined;
  }
}

/** The nearest folder from `cwd` up with ohmygame.json, if any. */
export async function findProject(cwd: string): Promise<string | undefined> {
  return findProjectFrom(await existingDirectory(cwd));
}

/** The project folder for `cwd`: the nearest folder with ohmygame.json, else `cwd` itself. */
export async function projectRoot(cwd: string): Promise<string> {
  const start = await existingDirectory(cwd);
  return findProjectFrom(start) ?? start;
}

/**
 * Resolves the canonical chat-owning project root for a working directory: walks up to the nearest `ohmygame.json`,
 * unwrapping a Skill Studio's clean-room `<studio>/sandbox` (`"sandbox": true`) back to its enclosing Skill Studio so
 * Skill Lab chats own jobs, approvals, and searches run inside `sandbox/`. Falls back to canonicalized `cwd`.
 */
export function chatOwnerProjectSync(cwd: string): string {
  let start: string;
  try {
    start = realpathSync(cwd);
  } catch {
    start = path.resolve(cwd);
  }
  for (let folder = start; ; folder = path.dirname(folder)) {
    if (existsSync(path.join(folder, PROJECT_FILE))) {
      if (path.basename(folder) === "sandbox" && isSandboxProject(readProjectSettingsSync(folder))) {
        const parent = path.dirname(folder);
        if (existsSync(path.join(parent, PROJECT_FILE)) && (chosenSkillSync(parent) || chosenPluginSync(parent))) return parent;
      }
      return folder;
    }
    if (path.dirname(folder) === folder) return start;
  }
}

/** Pictures a project's cover can be. */
export const COVER_IMAGE = /\.(png|jpe?g|webp|gif)$/i;

/**
 * The picture ohmygame.json names as the project's cover (`"cover": "art/title.png"`), as a full path, when it's
 * there: a cover pointing outside the project or at a file since deleted counts as none.
 */
export const chosenCover = (root: string, settings?: Record<string, unknown>) => chosenPicture(root, "cover", settings);

/** The picture ohmygame.json names as the project's icon (`"icon": "art/logo.png"`), as `chosenCover` reads the cover. */
export const chosenIcon = (root: string, settings?: Record<string, unknown>) => chosenPicture(root, "icon", settings);

/** Whether a normalized POSIX project-relative path points at OhMyGame/Git metadata (`.ohmygame`, `.git`, `ohmygame.json`). */
export function isReservedProjectPath(relative: string): boolean {
  const lower = relative.toLowerCase();
  const top = lower.split("/")[0]!;
  return top === ".ohmygame" || top === ".git" || lower === PROJECT_FILE;
}

/** Normalizes a project-relative path to POSIX forward slashes without leading `./` or trailing `/`. */
export function normalizeProjectRelative(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
}

/** Lightweight synchronous read of `ohmygame.json`'s configured `design` path (normalized POSIX relative), or undefined. */
export function configuredDesignPathSync(root: string, settings?: Record<string, unknown>): string | undefined {
  const raw = settings ? settings.design : readProjectSettingsSync(root).design;
  if (typeof raw !== "string") return undefined;
  const cleaned = normalizeProjectRelative(raw.trim());
  if (!cleaned || path.posix.isAbsolute(cleaned) || /^[a-z]:/i.test(cleaned)) return undefined;
  const normalized = path.posix.normalize(cleaned).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return undefined;
  return isReservedProjectPath(normalized) ? undefined : normalized;
}

/**
 * The Markdown/document file ohmygame.json names as the game's main design document (`"design": "docs/design.md"`),
 * as a normalized project-relative path when it exists inside the project (excluding `.ohmygame`, `.git`, `ohmygame.json`, and symlinks out).
 */
export async function chosenDesign(root: string, settings?: Record<string, unknown>): Promise<string | undefined> {
  const raw = settings ? settings.design : await projectSetting(root, "design");
  if (typeof raw !== "string") return undefined;
  const cleaned = normalizeProjectRelative(raw.trim());
  if (!cleaned) return undefined;
  const full = path.resolve(root, cleaned);
  const relative = path.relative(root, full);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  if (isReservedProjectPath(relative.split(path.sep).join("/"))) return undefined;
  const info = await lstat(full).catch(() => undefined);
  if (!info || info.isDirectory() || info.isSymbolicLink()) return undefined;
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const realFile = await realpath(full).catch(() => undefined);
  if (!realFile || !isInsidePath(realRoot, realFile)) return undefined;
  const canonical = path.relative(realRoot, realFile).split(path.sep).join("/");
  if (isReservedProjectPath(canonical)) return undefined;
  return canonical;
}

/**
 * The library icon and background ohmygame.json chose (`"symbol": {"icon": "rocket", "tone": 2}`, `omg project icon
 * --symbol`), keeping only what this version knows: an icon or tone from a later one counts as not chosen.
 */
export async function chosenSymbol(root: string, settings?: Record<string, unknown>): Promise<{ icon?: string; tone?: number } | undefined> {
  const symbol = settings ? settings.symbol : await projectSetting(root, "symbol");
  if (!symbol || typeof symbol !== "object" || Array.isArray(symbol)) return undefined;
  const { icon, tone } = symbol as { icon?: unknown; tone?: unknown };
  const known = {
    ...(PROJECT_SYMBOLS.some((name) => name === icon) ? { icon: icon as string } : {}),
    ...(Number.isInteger(tone) && (tone as number) >= 0 && (tone as number) < PROJECT_TONES ? { tone: tone as number } : {}),
  };
  return Object.keys(known).length ? known : undefined;
}

/** ohmygame.json's object from its text (empty when missing or malformed). */
function settingsIn(text: string | undefined): Record<string, unknown> {
  try {
    const parsed = text === undefined ? undefined : parseJson(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Reads and parses ohmygame.json once (empty object when missing or malformed). */
export async function readProjectSettings(root: string): Promise<Record<string, unknown>> {
  return settingsIn(await readFile(path.join(root, PROJECT_FILE), "utf8").catch(() => undefined));
}

/** `readProjectSettings`, for callers that can't wait. */
export function readProjectSettingsSync(root: string): Record<string, unknown> {
  let text: string | undefined;
  try {
    text = readFileSync(path.join(root, PROJECT_FILE), "utf8");
  } catch {
    text = undefined;
  }
  return settingsIn(text);
}

/** What ohmygame.json says under `key`. */
export async function projectSetting(root: string, key: string): Promise<unknown> {
  return (await readProjectSettings(root))[key];
}

/** Reads and deduplicates valid plugin names from a parsed ohmygame.json object's `plugins` field. */
export function projectPluginsFrom(settings: Record<string, unknown>): string[] {
  if (!Array.isArray(settings.plugins)) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of settings.plugins) {
    if (typeof item !== "string" || item.length > 40 || !PLUGIN_NAME.test(item) || seen.has(item)) continue;
    seen.add(item);
    names.push(item);
  }
  return names;
}

/** The plugins starred for `root` in its ohmygame.json (`"plugins": ["godot", "tiled"]`). */
export function projectPlugins(root: string): string[] {
  return projectPluginsFrom(readProjectSettingsSync(root));
}

/**
 * A plugin project's plugin (`"plugin": "plugin"` in ohmygame.json, as `omg new --kind plugin` writes it): its folder
 * inside the project, as a full path, when it is there.
 */
export async function chosenPlugin(root: string, settings?: Record<string, unknown>): Promise<string | undefined> {
  const folder = settings ? settings.plugin : await projectSetting(root, "plugin");
  if (typeof folder !== "string" || !folder.trim()) return undefined;
  const full = path.resolve(root, folder);
  return isInsidePath(root, full) && existsSync(full) ? full : undefined;
}

/** Synchronous variant of `chosenPlugin`, for hot-path Studio sandbox ownership resolution. */
export function chosenPluginSync(root: string, settings?: Record<string, unknown>): string | undefined {
  const folder = settings ? settings.plugin : readProjectSettingsSync(root).plugin;
  if (typeof folder !== "string" || !folder.trim()) return undefined;
  const full = path.resolve(root, folder);
  return isInsidePath(root, full) && existsSync(full) ? full : undefined;
}

/**
 * A Skill Studio project's Skills folder (`"skill": "skills"` in ohmygame.json, as `omg new --kind skill` writes it):
 * its folder inside the project, as a full path, when it is there.
 */
export async function chosenSkill(root: string, settings?: Record<string, unknown>): Promise<string | undefined> {
  const folder = settings ? settings.skill : await projectSetting(root, "skill");
  if (typeof folder !== "string" || !folder.trim()) return undefined;
  const full = path.resolve(root, folder);
  return isInsidePath(root, full) && existsSync(full) ? full : undefined;
}

/** Synchronous variant of `chosenSkill`, for hot-path skill listing and session staging. */
export function chosenSkillSync(root: string, settings?: Record<string, unknown>): string | undefined {
  const folder = settings ? settings.skill : readProjectSettingsSync(root).skill;
  if (typeof folder !== "string" || !folder.trim()) return undefined;
  const full = path.resolve(root, folder);
  return isInsidePath(root, full) && existsSync(full) ? full : undefined;
}

/** True when `ohmygame.json` marks an isolated Skill Studio sandbox folder (`"sandbox": true`), which is excluded from the project list. */
export function isSandboxProject(settings: Record<string, unknown>): boolean {
  return settings.sandbox === true;
}

/** Atomically claims a unique directory inside `container` (`<base>`, `<base>-2`, …) for a new Plugin or Skill Studio. */
export async function claimStudioFolder(container: string, baseName: string): Promise<string> {
  await mkdir(container, { recursive: true });
  const stem = baseName.replace(/-\d+$/, "");
  for (let number = 1; ; number++) {
    const candidate = path.join(container, number === 1 ? baseName : `${stem}-${number}`);
    try {
      await mkdir(candidate);
      return await realpath(candidate);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw cause;
    }
  }
}

async function chosenPicture(root: string, key: "cover" | "icon", settings?: Record<string, unknown>): Promise<string | undefined> {
  const picture = settings ? settings[key] : await projectSetting(root, key);
  if (typeof picture !== "string" || !COVER_IMAGE.test(picture)) return undefined;
  const file = path.resolve(root, picture);
  return isInsidePath(root, file) && existsSync(file) ? file : undefined;
}

const settingsLock = keyedLock();

/**
 * Changes ohmygame.json: only a file that reads as an object is written back, with everything else in it kept. Changes
 * to one project wait for each other, so two at once both stay.
 */
export function changeSettings(root: string, change: (settings: Record<string, unknown>) => void): Promise<void> {
  return settingsLock(root, () => writeSettings(root, change));
}

async function writeSettings(root: string, change: (settings: Record<string, unknown>) => void): Promise<void> {
  const file = path.join(root, PROJECT_FILE);
  const text = await readFile(file, "utf8").catch(() => {
    throw new EngineError("not_found", `${root} has no ${PROJECT_FILE}.`, { next: "omg init" });
  });
  let settings: Record<string, unknown>;
  try {
    settings = parseJson(text) as Record<string, unknown>;
  } catch {
    throw new EngineError("conflict", `${file} isn't JSON, so it was left as it is; fix it first.`);
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new EngineError("conflict", `${file} doesn't hold an object, so it was left as it is.`);
  change(settings);
  // Written beside and renamed into place: a read meanwhile (choosing a model) sees the whole file, old or new.
  await writeStoredAsync(file, settings);
}

/** Canonicalizes `cwd` so relative paths compare cleanly against `projectRoot(cwd)` even when `cwd` is symlinked (e.g. macOS `/var` -> `/private/var`). */
export const canonicalCwd = (cwd: string): Promise<string> => realpath(cwd).catch(() => path.resolve(cwd));

/** Resolves `file` (relative to `cwd`) and verifies both its path and `realpath` stay inside `root` as a regular file. */
export async function resolveProjectInput(root: string, cwd: string, file: string): Promise<{ full: string; real: string; base: string }> {
  const [rootReal, base] = await Promise.all([realpath(root).catch(() => path.resolve(root)), canonicalCwd(cwd)]);
  const full = path.resolve(base, file);
  if (!isInsidePath(rootReal, full)) throw new EngineError("invalid_input", `${file} must be inside the project (${rootReal}).`);
  const real = await realpath(full).catch(() => {
    throw new EngineError("invalid_input", `No such file: ${file}`);
  });
  if (!isInsidePath(rootReal, real)) throw new EngineError("invalid_input", `${file} must be inside the project (${rootReal}).`);
  if (!(await stat(real).catch(() => undefined))?.isFile()) throw new EngineError("invalid_input", `${file} is not a file.`);
  return { full, real, base };
}

/**
 * Refuses any segment in `target` (relative to `root`) that Windows or other computers can't hold:
 * device names (CON, AUX, NUL, …), trailing dots or spaces, `<>:"|?*`, or control characters.
 */
export function assertProjectPathNames(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return;
  for (const part of relative.split(path.sep)) {
    const problem = nameProblem(part);
    if (problem) throw new EngineError("invalid_input", `${part} can't be a name; ${problem}.`);
  }
}

/** Verifies an output path `target` (resolved against a canonical base) stays inside `root` (even through symlinks) and won't overwrite a symlink or directory. */
export async function assertProjectOutput(root: string, target: string, label: string): Promise<void> {
  const rootReal = await realpath(root).catch(() => path.resolve(root));
  if (!isInsidePath(rootReal, target)) throw new EngineError("invalid_input", `${label} must be inside the project (${rootReal}).`);
  assertProjectPathNames(rootReal, target);
  let folder = path.dirname(target);
  while (!existsSync(folder)) {
    const parent = path.dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  const realFolder = await realpath(folder).catch(() => undefined);
  if (!realFolder || !isWithinPath(rootReal, realFolder)) {
    throw new EngineError("invalid_input", `${label} must be inside the project (${rootReal}).`);
  }
  const existing = await lstat(target).catch(() => undefined);
  if (existing?.isSymbolicLink()) throw new EngineError("invalid_input", `${label} is a symbolic link and can't be overwritten.`);
  if (existing?.isDirectory()) throw new EngineError("invalid_input", `${label} is a folder, not a file.`);
}

/** Writes `relative` under `root`, refusing a path that a link leads out of it. */
export async function writeInside(root: string, relative: string, body: Uint8Array): Promise<string> {
  const target = path.join(root, relative);
  assertProjectPathNames(root, target);
  // Check the deepest folder that exists before making any.
  let existing = path.dirname(target);
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const real = await realpath(existing);
  const rootReal = await realpath(root);
  if (!isWithinPath(rootReal, real)) throw new Error(`${relative} is outside the project`);
  if (existsSync(target) && (await lstat(target)).isSymbolicLink()) throw new Error(`${relative} is a link`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
  return target;
}
