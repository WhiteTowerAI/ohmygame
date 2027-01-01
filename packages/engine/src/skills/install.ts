// Installing Skills (`omg skill add`), as OhMyGame's: a source holds one Skill or many, each a folder with a SKILL.md.
// Sources: a folder or a zip on this computer, a market Skill by `publisher/name` (with the Skills it links to), or
// GitHub (`github:owner/repo[@tag]`, a github.com address, or `owner/repo` the market doesn't know): a release, else
// the repository as it is, or the folder an address names. A Skill goes to the engine's `skills/` (every project) or
// a project's `.agents/skills/`, as the folder its name says. `skills.json` keeps where each came from.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { extractTarGz } from "../core/process.ts";
import { readResponseBytes, ResponseTooLargeError } from "../core/network.ts";
import { fetchGitHubPublic, type GitHubTokenRef } from "../github/rate-limit.ts";
import { readStored, refuseUnreadable, replaceWith, type Stored, writeStored } from "../core/stored.ts";
import { unzip, unzipFile } from "../core/zip.ts";
import { globalSkills, PROJECT_SKILLS, readSkill, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";
import { downloadSkill, MAX_SKILL_BYTES, type MarketIndex, type MarketSkill, withLinks } from "./market.ts";
import { cleanUserPath, expandTilde, isInsidePath, isOsMetadata, isWithinPath, relativePath } from "../core/relative.ts";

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
export function hashSkillFolder(folder: string): string {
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
async function fromGitHub(owner: string, repo: string, ref: string | undefined, sub: string | undefined, dir: string, release: boolean, auth: GitHubTokenRef = {}): Promise<{ root: string; source: string }> {
  const api = process.env.OMG_GITHUB_API || "https://api.github.com";
  let tarball: string | undefined;
  let at = ref;
  if (release) {
    const answer = await fetchGitHubPublic(`${api}/repos/${owner}/${repo}/releases/${ref ? `tags/${encodeURIComponent(ref)}` : "latest"}`, { apiBase: api, auth, headers: { accept: "application/vnd.github+json" }, timeoutMs: 30_000, target: `${owner}/${repo}` });
    if (answer.ok) {
      const body = (await answer.json()) as { tarball_url?: string; tag_name?: string };
      tarball = body.tarball_url;
      at = body.tag_name ?? ref;
    } else if (answer.status !== 404) throw new EngineError("unavailable", `GitHub answered ${answer.status} for ${owner}/${repo}`, { retryable: answer.status >= 500 });
  }
  tarball ??= `${api}/repos/${owner}/${repo}/tarball${at ? `/${encodeURIComponent(at)}` : ""}`;
  const response = await fetchGitHubPublic(tarball, { apiBase: api, auth, timeoutMs: 120_000, target: `${owner}/${repo}` });
  if (response.status === 404) throw new EngineError("not_found", `GitHub has no ${owner}/${repo}${at ? ` at ${at}` : ""}`);
  if (!response.ok) throw new EngineError("unavailable", `Downloading ${owner}/${repo} failed: ${response.status}`, { retryable: response.status >= 500 });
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
export async function stageSource(home: string, source: string, cwd: string | undefined, market: (() => Promise<MarketIndex | undefined>) | undefined, auth?: GitHubTokenRef): Promise<Staged> {
  const dir = stagingDir(home);
  const done = () => rmSync(dir, { recursive: true, force: true });
  try {
    const cleaned = cleanUserPath(source, cwd);
    const local = path.resolve(cwd ?? process.cwd(), expandTilde(cleaned));
    const github = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*?))?)?\/?$/.exec(cleaned) ?? /^github:([\w.-]+)\/([\w.-]+)(?:@([^/]+))?(?:\/(.+))?$/.exec(cleaned);
    if (!github && existsSync(local)) {
      // Staged under the source's own name: a Skill whose SKILL.md names none is named as its folder.
      if (statSync(local).isDirectory()) {
        if (!findSkills(local).length) return { skills: [], source: local, done };
        const copy = path.join(dir, path.basename(local) || "source");
        // Async `cp` instead of `cpSync` because `cpSync` mangles non-ANSI Windows paths.
        await cp(local, copy, { recursive: true, verbatimSymlinks: true, filter: (from) => !/(^|[\\/])(\.git|node_modules)$/.test(from) });
        return { skills: skillsIn(copy), source: local, done };
      }
      if (/\.zip$/i.test(local)) {
        const out = path.join(dir, path.basename(local).replace(/\.zip$/i, "") || "source");
        await unzipFile(local, out, { maxFiles: MAX_FILES, maxBytes: MAX_SKILL_BYTES });
        return { skills: skillsIn(out), source: local, done };
      }
      throw new EngineError("invalid_input", `${cleaned} is neither a folder nor a .zip`);
    }
    const id = /^([a-z0-9-]+)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(cleaned);
    const index = id && !github ? await market?.() : undefined;
    if (id && index?.skills.some((skill) => skill.id === cleaned)) {
      const skills: FoundSkill[] = [];
      for (const skill of withLinks(index, [cleaned])) skills.push(await unpackMarketSkill(dir, skill));
      return { skills, source: `market:${cleaned}`, done };
    }
    const repo = github ?? /^([\w.-]+)\/([\w.-]+)(?:@([^/]+))?$/.exec(cleaned);
    if (repo) {
      const blob = /\/blob\//.test(cleaned) && repo[4]?.endsWith("SKILL.md") ? path.dirname(repo[4]) : repo[4];
      const fetched = await fromGitHub(repo[1]!, repo[2]!, repo[3], blob === "." ? undefined : blob, dir, !/\/tree\/|\/blob\//.test(cleaned), auth);
      return { skills: skillsIn(fetched.root), source: fetched.source, done };
    }
    throw new EngineError("not_found", `No folder, zip, market Skill or GitHub repository ${cleaned}`, { next: "omg skill market" });
  } catch (cause) {
    done();
    throw cause;
  }
}

/** Stages one or more signed market Skill archives in one directory (for updating a Skill and any newly linked dependencies). */
export async function stageMarketSkills(home: string, marketSkills: readonly MarketSkill[], sourceId = marketSkills[0]?.id ?? ""): Promise<Staged> {
  const dir = stagingDir(home);
  const done = () => rmSync(dir, { recursive: true, force: true });
  try {
    const skills: FoundSkill[] = [];
    for (const skill of marketSkills) skills.push(await unpackMarketSkill(dir, skill));
    return { skills, source: `market:${sourceId}`, done };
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

/** Where Skills came from; a file OhMyGame can't read is left as it is, and installing waits. */
export function loadRecords(home: string): Stored<Records> {
  return readStored<Records>(recordsFile(home), { version: 1, places: {} }, (value) => {
    if (value.version !== 1 || !value.places || typeof value.places !== "object" || Array.isArray(value.places)) return undefined;
    const disabled = Array.isArray(value.disabled) ? [...new Set(value.disabled.filter((name): name is string => typeof name === "string"))].sort() : undefined;
    return { version: 1, places: value.places as Record<string, Record<string, Record_>>, ...(disabled?.length ? { disabled } : {}) };
  });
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
export function devLinkSkill(
  home: string,
  sourceFolder: string,
  name: string,
  replace: boolean,
  mode?: "always" | "on-demand",
  options?: { preserveDisabled?: boolean },
): string {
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
  if (!options?.preserveDisabled) pruneDisabled(records, name);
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
  return loadRecords(home).value.places[placeKey(place)]?.[name];
}

/** All recorded Skills at `place`, by name. */
export function recordsAt(home: string, place: Place): Record<string, Record_> {
  return { ...loadRecords(home).value.places[placeKey(place)] };
}

/** The market ids of the Skills OhMyGame installed from the market that still exist on disk, anywhere. */
export function installedIds(home: string): Set<string> {
  const found = new Set<string>();
  for (const [place, entries] of Object.entries(loadRecords(home).value.places)) {
    const root = place === "global" ? globalSkills(home) : path.join(place, PROJECT_SKILLS);
    for (const [name, record] of Object.entries(entries)) {
      if (record.id && existsSync(path.join(root, name, "SKILL.md"))) found.add(record.id);
    }
  }
  return found;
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

export interface InstallExpectation {
  /** Destination folder must not exist immediately before swapping in. */
  absent?: true;
  /** Destination folder must still exist with this exact content digest immediately before swapping in. */
  sha256?: string;
}

/** Installs `skills` at `place`; a Skill already there of a name goes only with `replace`. Nothing is installed when one can't be. */
export async function install(
  home: string,
  place: Place,
  staged: Staged,
  skills: FoundSkill[],
  replace: boolean,
  expectations?: Record<string, InstallExpectation>,
): Promise<string[]> {
  const folder = placeFolder(home, place);
  const there = skills.filter((skill) => existsSync(path.join(folder, skill.name)));
  if (there.length && !replace) throw new EngineError("conflict", `${there.map((skill) => skill.name).join(", ")} ${there.length === 1 ? "is" : "are"} already installed there`, { next: "add --replace to replace" });
  refuseUnreadable(loadRecords(home), recordsFile(home));
  mkdirSync(folder, { recursive: true });
  // Stage every copy beside the destination first so copy failures never touch existing installs.
  const temps: string[] = [];
  const prepared: { skill: FoundSkill; temporary: string; target: string; backup?: string }[] = [];
  const swapped: { target: string; backup?: string }[] = [];
  try {
    for (const skill of skills) {
      // Not with cpSync: on Windows it mangles non-ANSI paths (such as a project under `中文`) beside the project.
      const temporary = path.join(folder, `.ohmygame-staging-${randomBytes(4).toString("hex")}`);
      temps.push(temporary);
      await cp(skill.folder, temporary, { recursive: true, filter: (from) => from === skill.folder || !isOsMetadata(path.basename(from)) });
      if (!skill.id && !readSkill(temporary)) ensureSkillName(path.join(temporary, "SKILL.md"), skill.name);
      prepared.push({ skill, temporary, target: path.join(folder, skill.name) });
    }
    // Revalidate expected destination state synchronously right before swapping (zero awaits between check and rename).
    if (expectations) {
      for (const item of prepared) {
        const expected = expectations[item.skill.name];
        if (!expected) continue;
        const exists = Boolean(lstatSync(item.target, { throwIfNoEntry: false }));
        if (expected.absent && exists) {
          throw new EngineError("conflict", `${item.skill.name} appeared locally while staging; review the update again before confirming.`);
        }
        if (expected.sha256 !== undefined) {
          let currentHash: string | undefined;
          try {
            currentHash = exists ? hashSkillFolder(item.target) : undefined;
          } catch {
            currentHash = undefined;
          }
          if (currentHash !== expected.sha256) {
            throw new EngineError("conflict", `${item.skill.name} was edited locally after preview; review the update again before confirming.`);
          }
        }
      }
    }
    for (const item of prepared) {
      if (lstatSync(item.target, { throwIfNoEntry: false })) {
        item.backup = path.join(folder, `.ohmygame-backup-${randomBytes(4).toString("hex")}`);
        replaceWith(item.target, item.backup);
      }
      replaceWith(item.temporary, item.target);
      swapped.push({ target: item.target, ...(item.backup ? { backup: item.backup } : {}) });
    }
    const installed = prepared.map(({ skill, target }) => ({ skill, sha256: skill.id ? hashSkillFolder(target) : undefined }));
    // Keep backups intact until `skills.json` persists cleanly so metadata failure rolls back the folder swaps too.
    const stored = loadRecords(home);
    refuseUnreadable(stored, recordsFile(home));
    const records = stored.value;
    const placeRecords = (records.places[placeKey(place)] ??= {});
    for (const { skill, sha256 } of installed) {
      const previousMode = place.scope === "global" ? placeRecords[skill.name]?.mode : undefined;
      placeRecords[skill.name] = {
        source: staged.source,
        ...(skill.id ? { id: skill.id, version: skill.version!, ...(sha256 ? { sha256 } : {}) } : {}),
        ...(previousMode === "on-demand" ? { mode: "on-demand" as const } : {}),
        at: new Date().toISOString(),
      };
    }
    writeStored(recordsFile(home), records);
  } catch (cause) {
    // Roll back any folders already swapped and clean up all staging folders before rethrowing.
    for (let at = swapped.length - 1; at >= 0; at--) {
      const done = swapped[at]!;
      rmSync(done.target, { recursive: true, force: true });
      if (done.backup && lstatSync(done.backup, { throwIfNoEntry: false })) {
        try {
          replaceWith(done.backup, done.target);
        } catch {
          // Leave backup in place if rollback fails.
        }
      }
    }
    for (const item of prepared) {
      if (item.backup && !swapped.some((done) => done.backup === item.backup) && lstatSync(item.backup, { throwIfNoEntry: false }) && !lstatSync(item.target, { throwIfNoEntry: false })) {
        try {
          replaceWith(item.backup, item.target);
        } catch {
          // Leave backup in place if rollback fails.
        }
      }
    }
    for (const temporary of temps) rmSync(temporary, { recursive: true, force: true });
    throw cause;
  }
  for (const item of prepared) {
    if (!item.backup) continue;
    try {
      rmSync(item.backup, { recursive: true, force: true });
    } catch {
      // Metadata and swapped folders are already committed; ignore locked backup cleanup errors.
    }
  }
  return prepared.map((item) => item.target);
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
  if (from.scope === "global") {
    const info = lstatSync(source, { throwIfNoEntry: false });
    const rec = loadRecords(home).value.places.global?.[name];
    if (info?.isSymbolicLink() || rec?.dev) {
      throw new EngineError("invalid_input", `${name} is dev-linked from a local folder and can't be moved into a project; install a copy into the project instead.`);
    }
  }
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
    if (record) {
      const movedRecord: Record_ = { ...record };
      if (to.scope === "project") delete movedRecord.mode;
      (records.places[placeKey(to)] ??= {})[name] = movedRecord;
    } else delete records.places[placeKey(to)]?.[name];
    if (from.scope === "global") pruneDisabled(records, name);
    writeStored(recordsFile(home), records);
  }
  return target;
}
