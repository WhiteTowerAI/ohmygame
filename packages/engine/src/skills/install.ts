// Installing Skills (`omg skill add`), as OhMyGame's: a source holds one Skill or many, each a folder with a SKILL.md.
// Sources: a folder or a zip on this computer, a market Skill by `publisher/name` (with the Skills it links to), or
// GitHub (`github:owner/repo[@tag]`, a github.com address, or `owner/repo` the market doesn't know): a release, else
// the repository as it is, or the folder an address names. A Skill goes to the engine's `skills/` (every project) or
// a project's `.agents/skills/`, as the folder its name says. `skills.json` keeps where each came from.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { extractTarGz } from "../core/process.ts";
import { netFetch, readResponseBytes, ResponseTooLargeError } from "../core/network.ts";
import { cachedFile, readStored, refuseUnreadable, replaceWith, type Stored, writeStored } from "../core/stored.ts";
import { unzip, unzipFile } from "../core/zip.ts";
import { globalSkills, PROJECT_SKILLS, readSkill, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";
import { downloadSkill, MAX_SKILL_BYTES, type MarketIndex, type MarketSkill, withLinks } from "./market.ts";
import { expandTilde, isInsidePath, isOsMetadata, isWithinPath, relativePath } from "../core/relative.ts";

const MAX_FILES = 5_000;
const SCRIPT_FILE = /\.(sh|py|js|mjs|cjs|ts|rb|ps1|bat)$/i;

/** A Skill found in a source, ready to install. */
export interface FoundSkill {
  name: string;
  description: string;
  /** Its folder in the staged source. */
  folder: string;
  /** Has files an agent might run. */
  scripts: boolean;
  /** For a market Skill: its id and version. */
  id?: string;
  version?: string;
}

/** A source unpacked in a folder of its own, removed by `done`. */
export interface Staged {
  skills: FoundSkill[];
  /** How the source is written down: a folder, `github:owner/repo@ref[/path]`, `market:publisher/name`. */
  source: string;
  done(): void;
}

/** Where to install: the engine's (every project), or a project's own. */
export type Place = { scope: "global" } | { scope: "project"; root: string };

export const placeFolder = (home: string, place: Place) => (place.scope === "global" ? globalSkills(home) : path.join(place.root, PROJECT_SKILLS));

/** The Skill folders under `root`: each folder with a SKILL.md, not looked into further; hidden ones, OS clutter and node_modules skipped. */
function findSkills(root: string, depth = 5): string[] {
  if (existsSync(path.join(root, "SKILL.md"))) return [root];
  if (depth === 0) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules" && !isOsMetadata(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => findSkills(path.join(root, entry.name), depth - 1));
}

/** Walks a Skill folder to measure size, file count, and whether it contains executable scripts. */
export function folderStats(folder: string): { files: number; size: number; scripts: boolean } {
  let files = 0;
  let size = 0;
  let scripts = false;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (isOsMetadata(entry)) continue;
      const full = path.join(dir, entry);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(full);
      else {
        files++;
        size += info.size;
        if (SCRIPT_FILE.test(entry) || info.mode & 0o111) scripts = true;
      }
    }
  };
  try {
    walk(folder);
  } catch {
    // Missing or unreadable folder reports zeroes.
  }
  return { files, size, scripts };
}

/** Content hash of a Skill folder (sorted POSIX relative paths + file contents), for detecting local edits before updates. */
function hashSkillFolder(folder: string): string {
  const hash = createHash("sha256");
  const files: { rel: string; full: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (isOsMetadata(entry)) continue;
      const full = path.join(dir, entry);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(full);
      else if (info.isFile()) files.push({ rel: relativePath(folder, full), full });
    }
  };
  walk(folder);
  for (const file of files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    hash.update(`${file.rel}\0`);
    hash.update(readFileSync(file.full));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Whether a Skill's files on disk differ from (or lack) the hash recorded when it was installed. */
export function isSkillModified(folder: string, recordedSha256: string | undefined): boolean {
  if (!recordedSha256) return true;
  try {
    return hashSkillFolder(folder) !== recordedSha256;
  } catch {
    return true;
  }
}

/** Refuses links and too much, anywhere in a Skill; says whether it has scripts. */
function checkFolder(folder: string, name: string, boundary?: string): boolean {
  let files = 0;
  let bytes = 0;
  let scripts = false;
  if (lstatSync(folder).isSymbolicLink()) throw new EngineError("invalid_input", `${name} is a link; Skills can't have links`);
  const realRoot = realpathSync(folder);
  const realBoundary = boundary ? realpathSync(boundary) : realRoot;
  if (!isWithinPath(realBoundary, realRoot))
    throw new EngineError("invalid_input", `${name} escapes its source folder`);
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (isOsMetadata(entry)) continue;
      const full = path.join(dir, entry);
      const info = lstatSync(full);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
        throw new EngineError("invalid_input", `${name} has a link (${relativePath(folder, full)}); Skills can't have links`);
      const realFull = realpathSync(full);
      if (!isInsidePath(realRoot, realFull)) throw new EngineError("invalid_input", `${name} has a path outside its folder`);
      if (info.isDirectory()) walk(full);
      else {
        files++;
        bytes += info.size;
        if (SCRIPT_FILE.test(entry) || info.mode & 0o111) scripts = true;
      }
    }
  };
  walk(folder);
  if (files > MAX_FILES || bytes > MAX_SKILL_BYTES) throw new EngineError("invalid_input", `${name} is larger than a Skill may be (5,000 files, 50 MB)`);
  return scripts;
}

/** The Skills in `root`, named as their SKILL.md says (else as their folder). */
function skillsIn(root: string): FoundSkill[] {
  const found = findSkills(root).flatMap((folder) => {
    const read = readSkill(folder);
    const name = [read?.name, path.basename(folder)].find((each) => each && SKILL_NAME.test(each) && each.length <= SKILL_NAME_MAX);
    if (!name) return [];
    return [{ name, description: read?.description ?? "", folder, scripts: checkFolder(folder, name, root) }];
  });
  const names = new Set<string>();
  return found.filter((skill) => !names.has(skill.name) && names.add(skill.name));
}

const stagingDir = (home: string) => {
  mkdirSync(path.join(home, "tmp"), { recursive: true });
  return mkdtempSync(path.join(home, "tmp", "skill-"));
};

/** Unpacks a GitHub repository at a release (the latest when no tag), else at its default branch or `ref`. */
async function fromGitHub(owner: string, repo: string, ref: string | undefined, sub: string | undefined, dir: string, release: boolean): Promise<{ root: string; source: string }> {
  const api = process.env.OMG_GITHUB_API || "https://api.github.com";
  let tarball: string | undefined;
  let at = ref;
  if (release) {
    const answer = await netFetch(`${api}/repos/${owner}/${repo}/releases/${ref ? `tags/${encodeURIComponent(ref)}` : "latest"}`, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(30_000) });
    if (answer.ok) {
      const body = (await answer.json()) as { tarball_url?: string; tag_name?: string };
      tarball = body.tarball_url;
      at = body.tag_name ?? ref;
    } else if (answer.status !== 404) throw new EngineError("unavailable", `GitHub answered ${answer.status} for ${owner}/${repo}`, { retryable: true });
  }
  tarball ??= `${api}/repos/${owner}/${repo}/tarball${at ? `/${encodeURIComponent(at)}` : ""}`;
  const response = await netFetch(tarball, { signal: AbortSignal.timeout(120_000) });
  if (response.status === 404) throw new EngineError("not_found", `GitHub has no ${owner}/${repo}${at ? ` at ${at}` : ""}`);
  if (!response.ok) throw new EngineError("unavailable", `Downloading ${owner}/${repo} failed: ${response.status}`, { retryable: true });
  let bytes: Uint8Array;
  try {
    bytes = await readResponseBytes(response, MAX_SKILL_BYTES, `${owner}/${repo}`);
  } catch (cause) {
    if (cause instanceof ResponseTooLargeError) throw new EngineError("invalid_input", cause.message);
    throw cause;
  }
  const archive = path.join(dir, "source.tar.gz");
  writeFileSync(archive, bytes);
  const out = path.join(dir, "source");
  mkdirSync(out);
  await extractTarGz(archive, out, { label: `${owner}/${repo}`, maxEntries: MAX_FILES * 2, maxBytes: MAX_SKILL_BYTES * 5 });
  const realOut = realpathSync(out);
  const top = readdirSync(realOut, { withFileTypes: true }).filter((entry) => !isOsMetadata(entry.name));
  let root = top.length === 1 && top[0]!.isDirectory() ? path.join(realOut, top[0]!.name) : realOut;
  if (sub) {
    root = path.join(root, sub);
    if (!existsSync(root)) throw new EngineError("not_found", `${owner}/${repo} has no ${sub}`);
    const realTarget = realpathSync(root);
    if (!isWithinPath(realOut, realTarget))
      throw new EngineError("not_found", `${owner}/${repo} has no ${sub}`);
    root = realTarget;
  }
  return { root, source: `github:${owner}/${repo}${at ? `@${at}` : ""}${sub ? `/${sub}` : ""}` };
}

/** Downloads and unpacks one signed market Skill archive into `dir`, checking its single-folder shape and safety limits. */
async function unpackMarketSkill(dir: string, skill: MarketSkill): Promise<FoundSkill> {
  const out = path.join(dir, skill.id.replace("/", "--"));
  await unzip(await downloadSkill(skill), out, { maxFiles: MAX_FILES, maxBytes: MAX_SKILL_BYTES });
  const folder = path.join(out, skill.name);
  if (!existsSync(path.join(folder, "SKILL.md")) || readdirSync(out).length !== 1) throw new EngineError("invalid_input", `${skill.id}'s archive doesn't hold just ${skill.name}`);
  return { name: skill.name, description: skill.description, folder, scripts: checkFolder(folder, skill.name), id: skill.id, version: skill.release.version };
}

/**
 * Unpacks `source` into a folder of its own and finds its Skills. `market` is the market's index when it could be
 * read: an `owner/name` it lists comes from there.
 */
export async function stageSource(home: string, source: string, cwd: string | undefined, market: (() => Promise<MarketIndex | undefined>) | undefined): Promise<Staged> {
  const dir = stagingDir(home);
  const done = () => rmSync(dir, { recursive: true, force: true });
  try {
    const local = path.resolve(cwd ?? process.cwd(), expandTilde(source));
    const github = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*?))?)?\/?$/.exec(source) ?? /^github:([\w.-]+)\/([\w.-]+)(?:@([^/]+))?(?:\/(.+))?$/.exec(source);
    if (!github && existsSync(local)) {
      // Staged under the source's own name: a Skill whose SKILL.md names none is named as its folder.
      if (statSync(local).isDirectory()) {
        const copy = path.join(dir, path.basename(local) || "source");
        cpSync(local, copy, { recursive: true, verbatimSymlinks: true, filter: (from) => !/(^|[\\/])(\.git|node_modules)$/.test(from) });
        return { skills: skillsIn(copy), source: local, done };
      }
      if (/\.zip$/i.test(local)) {
        const out = path.join(dir, path.basename(local).replace(/\.zip$/i, "") || "source");
        await unzipFile(local, out, { maxFiles: MAX_FILES, maxBytes: MAX_SKILL_BYTES });
        return { skills: skillsIn(out), source: local, done };
      }
      throw new EngineError("invalid_input", `${source} is neither a folder nor a .zip`);
    }
    const id = /^([a-z0-9-]+)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(source);
    const index = id && !github ? await market?.() : undefined;
    if (id && index?.skills.some((skill) => skill.id === source)) {
      const skills: FoundSkill[] = [];
      for (const skill of withLinks(index, [source])) skills.push(await unpackMarketSkill(dir, skill));
      return { skills, source: `market:${source}`, done };
    }
    const repo = github ?? /^([\w.-]+)\/([\w.-]+)$/.exec(source);
    if (repo) {
      const blob = /\/blob\//.test(source) && repo[4]?.endsWith("SKILL.md") ? path.dirname(repo[4]) : repo[4];
      const fetched = await fromGitHub(repo[1]!, repo[2]!, repo[3], blob === "." ? undefined : blob, dir, !/\/tree\/|\/blob\//.test(source));
      return { skills: skillsIn(fetched.root), source: fetched.source, done };
    }
    throw new EngineError("not_found", `No folder, zip, market Skill or GitHub repository ${source}`, { next: "omg skill market" });
  } catch (cause) {
    done();
    throw cause;
  }
}

/** Stages a single market Skill archive alone (without linked Skills), for updating an installed market Skill. */
export async function stageMarketSkill(home: string, skill: MarketSkill): Promise<Staged> {
  const dir = stagingDir(home);
  const done = () => rmSync(dir, { recursive: true, force: true });
  try {
    return { skills: [await unpackMarketSkill(dir, skill)], source: `market:${skill.id}`, done };
  } catch (cause) {
    done();
    throw cause;
  }
}

export interface Record_ {
  source: string;
  id?: string;
  version?: string;
  sha256?: string;
  at: string;
  /** Linked live from a local folder (`omg skill dev`) rather than copied. */
  dev?: true;
  /** Global activation mode: "always" (default) or "on-demand" (enabled per project in ohmygame.json or via @mention). */
  mode?: "always" | "on-demand";
}

interface Records {
  version: 1;
  /** By place ("global" or a project's folder), then by name. */
  places: Record<string, Record<string, Record_>>;
  /** Global Skill names turned off across all projects. */
  disabled?: string[];
}

const recordsFile = (home: string) => path.join(home, "skills.json");
const placeKey = (place: Place) => (place.scope === "global" ? "global" : place.root);

const readRecordsFile = cachedFile((file): Stored<Records> =>
  readStored<Records>(file, { version: 1, places: {} }, (value) => {
    if (value.version !== 1 || !value.places || typeof value.places !== "object" || Array.isArray(value.places)) return undefined;
    const disabled = Array.isArray(value.disabled) ? [...new Set(value.disabled.filter((name): name is string => typeof name === "string"))].sort() : undefined;
    return { version: 1, places: value.places as Record<string, Record<string, Record_>>, ...(disabled?.length ? { disabled } : {}) };
  }),
);

/** Read-only cached view of `<home>/skills.json` (never mutate the returned object). */
export function readRecords(home: string): Stored<Records> {
  return readRecordsFile(recordsFile(home));
}

/** Mutable copy of `<home>/skills.json` for write paths; a file OhMyGame can't read is left as it is. */
function loadRecords(home: string): Stored<Records> {
  const cached = readRecordsFile(recordsFile(home));
  return cached.unreadable ? cached : { value: structuredClone(cached.value) };
}

/** Removes `name` from `records.disabled`, returning whether it changed. */
function pruneDisabled(records: Records, name: string): boolean {
  if (!records.disabled?.includes(name)) return false;
  const next = records.disabled.filter((each) => each !== name);
  if (next.length) records.disabled = next;
  else delete records.disabled;
  return true;
}

/** Turns a global Skill on or off across all projects in `<home>/skills.json`. */
export function setGlobalEnabled(home: string, name: string, enabled: boolean): void {
  const stored = loadRecords(home);
  refuseUnreadable(stored, recordsFile(home));
  const records = stored.value;
  const set = new Set(records.disabled ?? []);
  if (enabled) set.delete(name);
  else set.add(name);
  if (set.size) records.disabled = [...set].sort();
  else delete records.disabled;
  writeStored(recordsFile(home), records);
}

/** Sets a global Skill's activation mode ("always" or "on-demand") in `<home>/skills.json`. */
export function setGlobalMode(home: string, name: string, mode: "always" | "on-demand"): void {
  const stored = loadRecords(home);
  refuseUnreadable(stored, recordsFile(home));
  const records = stored.value;
  const existing = records.places.global?.[name];
  const next: Record_ = existing
    ? { ...existing }
    : { source: path.join(globalSkills(home), name), at: new Date().toISOString() };
  if (mode === "on-demand") next.mode = "on-demand";
  else delete next.mode;
  (records.places.global ??= {})[name] = next;
  writeStored(recordsFile(home), records);
}

/** Links a local Skill folder directly into `<home>/skills/<name>` (`omg skill dev`) without copying it. */
export function devLinkSkill(home: string, sourceFolder: string, name: string, replace: boolean, mode?: "always" | "on-demand"): string {
  if (!SKILL_NAME.test(name) || name.length > SKILL_NAME_MAX || name === "ohmygame") {
    throw new EngineError("invalid_input", `"${name}" can't be a Skill's name.`);
  }
  const realSource = realpathSync(sourceFolder);
  checkFolder(realSource, name);
  const root = globalSkills(home);
  const target = path.join(root, name);
  const stored = loadRecords(home);
  refuseUnreadable(stored, recordsFile(home));
  const existingRecord = stored.value.places.global?.[name];
  const sameLink = Boolean(existingRecord?.dev && existingRecord.source === realSource && lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink());
  if (!sameLink && lstatSync(target, { throwIfNoEntry: false }) && !replace) {
    throw new EngineError("conflict", `${name} is already installed for every project`, { next: "add --replace to replace" });
  }
  mkdirSync(root, { recursive: true });
  const existingStat = lstatSync(target, { throwIfNoEntry: false });
  if (existingStat?.isSymbolicLink()) unlinkSync(target);
  else if (existingStat) rmSync(target, { recursive: true, force: true });
  symlinkSync(realSource, target, process.platform === "win32" ? "junction" : "dir");
  const records = stored.value;
  const effectiveMode = mode ?? existingRecord?.mode;
  (records.places.global ??= {})[name] = {
    source: realSource,
    dev: true,
    ...(effectiveMode === "on-demand" ? { mode: "on-demand" } : {}),
    at: new Date().toISOString(),
  };
  pruneDisabled(records, name);
  writeStored(recordsFile(home), records);
  return target;
}

/** Relocates dev-linked Skill symlinks and records when their parent project folder moves from `from` to `to`. */
export function relocateDevSkills(home: string, from: string, to: string): string[] {
  const stored = loadRecords(home);
  if (stored.unreadable) return [];
  const globals = stored.value.places.global;
  if (!globals) return [];
  const moved: string[] = [];
  for (const [name, record] of Object.entries(globals)) {
    if (!record.dev || !isWithinPath(from, record.source)) continue;
    const rel = path.relative(from, record.source);
    const nextSource = rel ? path.join(to, rel) : to;
    record.source = nextSource;
    const link = path.join(globalSkills(home), name);
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
      unlinkSync(link);
      symlinkSync(nextSource, link, process.platform === "win32" ? "junction" : "dir");
    }
    moved.push(name);
  }
  if (moved.length) writeStored(recordsFile(home), stored.value);
  return moved;
}

/** Copies a Skill folder cleanly into `targetFolder` (stripping symlinks & dotfiles), rewriting frontmatter `name` if renamed. */
export async function copySkillClean(sourceFolder: string, targetFolder: string, targetName: string): Promise<void> {
  const realSource = realpathSync(sourceFolder);
  if (!existsSync(path.join(realSource, "SKILL.md"))) {
    throw new EngineError("not_found", `${sourceFolder} has no SKILL.md.`);
  }
  mkdirSync(path.dirname(targetFolder), { recursive: true });
  const temp = path.join(path.dirname(targetFolder), `.ohmygame-fork-${randomBytes(4).toString("hex")}`);
  try {
    await cp(realSource, temp, {
      recursive: true,
      filter: (src) => {
        if (src === realSource) return true;
        const base = path.basename(src);
        if (base.startsWith(".") || base === "node_modules") return false;
        return lstatSync(src, { throwIfNoEntry: false })?.isSymbolicLink() === false;
      },
    });
    const skillMd = path.join(temp, "SKILL.md");
    const raw = readFileSync(skillMd, "utf8").replace(/^\uFEFF/, "");
    const front = /^---(\r?\n)([\s\S]*?\r?\n)?---(?=$|\r?\n)/.exec(raw);
    if (front) {
      const bodyFront = front[2] ?? "";
      const nextFront = /^name:[ \t]*.*$/m.test(bodyFront)
        ? bodyFront.replace(/^name:[ \t]*.*$/m, `name: ${targetName}`)
        : `name: ${targetName}${front[1]}${bodyFront}`;
      writeFileSync(skillMd, `---${front[1]}${nextFront}---${raw.slice(front[0].length)}`, "utf8");
    } else {
      writeFileSync(skillMd, `---\nname: ${targetName}\n---\n\n${raw}`, "utf8");
    }
    rmSync(targetFolder, { recursive: true, force: true });
    replaceWith(temp, targetFolder);
  } catch (cause) {
    rmSync(temp, { recursive: true, force: true });
    throw cause;
  }
}

/** Where an installed Skill came from, if OhMyGame installed it. */
export function recordOf(home: string, place: Place, name: string): Record_ | undefined {
  return readRecords(home).value.places[placeKey(place)]?.[name];
}

/** All recorded Skills at `place`, by name. */
export function recordsAt(home: string, place: Place): Record<string, Record_> {
  return { ...readRecords(home).value.places[placeKey(place)] };
}

/** The market ids of the Skills OhMyGame installed from the market, anywhere. */
export function installedIds(home: string): Set<string> {
  return new Set(Object.values(readRecords(home).value.places).flatMap((place) => Object.values(place).flatMap((record) => (record.id ? [record.id] : []))));
}

/** The Skills `names` asks for (all when absent) and the ones already there that installing them would replace. */
export function choose(staged: Staged, names: string[] | undefined, home: string, place: Place): { skills: FoundSkill[]; replacing: string[] } {
  if (!staged.skills.length) throw new EngineError("not_found", `${staged.source} has no Skills: no folder with a SKILL.md`);
  const unknown = names?.filter((name) => !staged.skills.some((skill) => skill.name === name));
  if (unknown?.length) throw new EngineError("not_found", `${staged.source} has no ${unknown.join(", ")}; it has ${staged.skills.map((skill) => skill.name).join(", ")}`);
  // A market Skill comes with the Skills it links to, whatever `names` says.
  const skills = names && !staged.source.startsWith("market:") ? staged.skills.filter((skill) => names.includes(skill.name)) : staged.skills;
  const folder = placeFolder(home, place);
  return { skills, replacing: skills.filter((skill) => existsSync(path.join(folder, skill.name))).map((skill) => skill.name) };
}

/** Adds `name: <name>` to a SKILL.md that omitted it so listing and agents load the installed Skill. */
function ensureSkillName(file: string, name: string): void {
  const raw = readFileSync(file, "utf8");
  const text = raw.replace(/^\uFEFF/, "");
  const front = /^---(\r?\n)([\s\S]*?\r?\n)?---(?=$|\r?\n)/.exec(text);
  const named = front
    ? `---${front[1]}${/^name:[ \t]*$/m.test(front[2] ?? "") ? (front[2] ?? "").replace(/^name:[ \t]*$/m, `name: ${name}`) : `name: ${name}${front[1]}${front[2] ?? ""}`}---${text.slice(front[0].length)}`
    : `---\nname: ${name}\n---\n\n${text}`;
  writeFileSync(file, named, "utf8");
}

/** Installs `skills` at `place`; a Skill already there of a name goes only with `replace`. Nothing is installed when one can't be. */
export async function install(home: string, place: Place, staged: Staged, skills: FoundSkill[], replace: boolean): Promise<string[]> {
  const folder = placeFolder(home, place);
  const there = skills.filter((skill) => existsSync(path.join(folder, skill.name)));
  if (there.length && !replace) throw new EngineError("conflict", `${there.map((skill) => skill.name).join(", ")} ${there.length === 1 ? "is" : "are"} already installed there`, { next: "add --replace to replace" });
  refuseUnreadable(loadRecords(home), recordsFile(home));
  mkdirSync(folder, { recursive: true });
  const installed: { skill: FoundSkill; sha256: string | undefined }[] = [];
  for (const skill of skills) {
    // Copied beside it first, so a Skill is either the old one or the whole new one. Not with cpSync: on Windows it
    // writes a name outside the ANSI code page (a project under `中文`) mangled, beside the project.
    const temporary = path.join(folder, `.ohmygame-staging-${randomBytes(4).toString("hex")}`);
    await cp(skill.folder, temporary, { recursive: true, filter: (from) => from === skill.folder || !isOsMetadata(path.basename(from)) });
    if (!skill.id && !readSkill(temporary)) ensureSkillName(path.join(temporary, "SKILL.md"), skill.name);
    const installedFolder = path.join(folder, skill.name);
    rmSync(installedFolder, { recursive: true, force: true });
    replaceWith(temporary, installedFolder);
    installed.push({ skill, sha256: skill.id ? hashSkillFolder(installedFolder) : undefined });
  }
  // Read again after the copies, so a record written meanwhile stays.
  const stored = loadRecords(home);
  refuseUnreadable(stored, recordsFile(home));
  const records = stored.value;
  for (const { skill, sha256 } of installed) (records.places[placeKey(place)] ??= {})[skill.name] = { source: staged.source, ...(skill.id ? { id: skill.id, version: skill.version!, ...(sha256 ? { sha256 } : {}) } : {}), at: new Date().toISOString() };
  writeStored(recordsFile(home), records);
  return skills.map((skill) => path.join(folder, skill.name));
}

/** Removes an installed Skill (or unlinks a dev-linked Skill without deleting its source) and its record. */
export function remove(home: string, place: Place, name: string): string {
  const folder = path.join(placeFolder(home, place), name);
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (!SKILL_NAME.test(name) || (!info?.isSymbolicLink() && !existsSync(path.join(folder, "SKILL.md")))) {
    throw new EngineError("not_found", `No Skill ${name} ${place.scope === "global" ? "for every project" : "in this project"}`, { next: "omg skill list" });
  }
  if (info?.isSymbolicLink()) unlinkSync(folder);
  else rmSync(folder, { recursive: true, force: true });
  const stored = loadRecords(home);
  if (!stored.unreadable) {
    let changed = false;
    if (stored.value.places[placeKey(place)]?.[name]) {
      delete stored.value.places[placeKey(place)]![name];
      changed = true;
    }
    if (place.scope === "global" && pruneDisabled(stored.value, name)) changed = true;
    if (changed) writeStored(recordsFile(home), stored.value);
  }
  return folder;
}

/** Moves a Skill from one place to another with its record; one of the name there goes only with `replace`. */
export async function move(home: string, from: Place, to: Place, name: string, replace: boolean): Promise<string> {
  const source = path.join(placeFolder(home, from), name);
  if (!SKILL_NAME.test(name) || !existsSync(path.join(source, "SKILL.md"))) throw new EngineError("not_found", `No Skill ${name} ${from.scope === "global" ? "for every project" : "in this project"}`, { next: "omg skill list" });
  const folder = placeFolder(home, to);
  const target = path.join(folder, name);
  if (existsSync(target) && !replace) throw new EngineError("conflict", `${name} is already there`, { next: "add --replace to replace it" });
  mkdirSync(folder, { recursive: true });
  // Copied beside it first, so the one there is either the old one or the whole moved one.
  const temporary = path.join(folder, `.ohmygame-staging-${randomBytes(4).toString("hex")}`);
  await cp(source, temporary, { recursive: true, verbatimSymlinks: true });
  rmSync(target, { recursive: true, force: true });
  replaceWith(temporary, target);
  rmSync(source, { recursive: true, force: true });
  const stored = loadRecords(home);
  if (!stored.unreadable) {
    const records = stored.value;
    const record = records.places[placeKey(from)]?.[name];
    if (record) delete records.places[placeKey(from)]![name];
    if (record) (records.places[placeKey(to)] ??= {})[name] = record;
    else delete records.places[placeKey(to)]?.[name];
    if (from.scope === "global") pruneDisabled(records, name);
    writeStored(recordsFile(home), records);
  }
  return target;
}
