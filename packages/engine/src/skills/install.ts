// Installing Skills (`omg skill add`), as OhMyGame's: a source holds one Skill or many, each a folder with a SKILL.md.
// Sources: a folder or a zip on this computer, a market Skill by `publisher/name` (with the Skills it links to), or
// GitHub (`github:owner/repo[@tag]`, a github.com address, or `owner/repo` the market doesn't know): a release, else
// the repository as it is, or the folder an address names. A Skill goes to the engine's `skills/` (every project) or
// a project's `.agents/skills/`, as the folder its name says. `skills.json` keeps where each came from.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { TAR, tarFailure, tarPath } from "../core/process.ts";
import { netFetch } from "../core/network.ts";
import { unzip } from "../core/zip.ts";
import { globalSkills, PROJECT_SKILLS, readSkill, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";
import { downloadSkill, MAX_SKILL_BYTES, type MarketIndex, type MarketSkill, withLinks } from "./market.ts";
import { relativePath } from "../core/relative.ts";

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

/** The Skill folders under `root`: each folder with a SKILL.md, not looked into further; hidden ones and node_modules skipped. */
function findSkills(root: string, depth = 5): string[] {
  if (existsSync(path.join(root, "SKILL.md"))) return [root];
  if (depth === 0) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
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

/** Content hash of a Skill folder (sorted relative paths + file contents), for detecting local edits before updates. */
function hashSkillFolder(folder: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(full);
      else {
        hash.update(`${relativePath(folder, full)}\0`);
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  walk(folder);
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
function checkFolder(folder: string, name: string): boolean {
  let files = 0;
  let bytes = 0;
  let scripts = false;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) throw new EngineError("invalid_input", `${name} has a link (${relativePath(folder, full)}); Skills can't have links`);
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
    return [{ name, description: read?.description ?? "", folder, scripts: checkFolder(folder, name) }];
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
    const answer = await netFetch(`${api}/repos/${owner}/${repo}/releases/${ref ? `tags/${encodeURIComponent(ref)}` : "latest"}`, { headers: { accept: "application/vnd.github+json" } });
    if (answer.ok) {
      const body = (await answer.json()) as { tarball_url?: string; tag_name?: string };
      tarball = body.tarball_url;
      at = body.tag_name ?? ref;
    } else if (answer.status !== 404) throw new EngineError("unavailable", `GitHub answered ${answer.status} for ${owner}/${repo}`, { retryable: true });
  }
  tarball ??= `${api}/repos/${owner}/${repo}/tarball${at ? `/${encodeURIComponent(at)}` : ""}`;
  const response = await netFetch(tarball);
  if (response.status === 404) throw new EngineError("not_found", `GitHub has no ${owner}/${repo}${at ? ` at ${at}` : ""}`);
  if (!response.ok) throw new EngineError("unavailable", `Downloading ${owner}/${repo} failed: ${response.status}`, { retryable: true });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_SKILL_BYTES) throw new EngineError("invalid_input", `${owner}/${repo} is larger than 50 MB`);
  writeFileSync(path.join(dir, "source.tar.gz"), bytes);
  const out = path.join(dir, "source");
  mkdirSync(out);
  const result = spawnSync(TAR, ["-xzf", tarPath(out, path.join(dir, "source.tar.gz"))], { cwd: out, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new EngineError("invalid_input", `${owner}/${repo} didn't unpack: ${tarFailure(result)}`);
  const top = readdirSync(out, { withFileTypes: true });
  let root = top.length === 1 && top[0]!.isDirectory() ? path.join(out, top[0]!.name) : out;
  if (sub) {
    root = path.join(root, sub);
    if (!root.startsWith(out + path.sep) || !existsSync(root)) throw new EngineError("not_found", `${owner}/${repo} has no ${sub}`);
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
    const local = path.resolve(cwd ?? process.cwd(), source.replace(/^~(?=$|\/)/, os.homedir()));
    const github = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*?))?)?\/?$/.exec(source) ?? /^github:([\w.-]+)\/([\w.-]+)(?:@([^/]+))?(?:\/(.+))?$/.exec(source);
    if (!github && existsSync(local)) {
      if (statSync(local).isDirectory()) {
        const copy = path.join(dir, "source");
        cpSync(local, copy, { recursive: true, verbatimSymlinks: true, filter: (from) => !/(^|\/)(\.git|node_modules)$/.test(from) });
        return { skills: skillsIn(copy), source: local, done };
      }
      if (local.endsWith(".zip")) {
        const out = path.join(dir, "source");
        await unzip(readFileSync(local), out, { maxFiles: MAX_FILES, maxBytes: MAX_SKILL_BYTES });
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
}

interface Records {
  version: 1;
  /** By place ("global" or a project's folder), then by name. */
  places: Record<string, Record<string, Record_>>;
}

const recordsFile = (home: string) => path.join(home, "skills.json");
const placeKey = (place: Place) => (place.scope === "global" ? "global" : place.root);

/** Where Skills came from; a file OhMyGame can't read is left as it is, and installing waits. */
function readRecords(home: string): Records {
  let text: string;
  try {
    text = readFileSync(recordsFile(home), "utf8");
  } catch {
    return { version: 1, places: {} };
  }
  const records = JSON.parse(text) as Records;
  if (records.version !== 1 || typeof records.places !== "object") throw new EngineError("conflict", `${recordsFile(home)} is from a newer OhMyGame or damaged; it was left as it is`);
  return records;
}

function writeRecords(home: string, records: Records): void {
  const temporary = `${recordsFile(home)}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`);
  renameSync(temporary, recordsFile(home));
}

/** Where an installed Skill came from, if OhMyGame installed it. */
export function recordOf(home: string, place: Place, name: string): Record_ | undefined {
  try {
    return readRecords(home).places[placeKey(place)]?.[name];
  } catch {
    return undefined;
  }
}

/** All recorded Skills at `place`, by name. */
export function recordsAt(home: string, place: Place): Record<string, Record_> {
  try {
    return { ...readRecords(home).places[placeKey(place)] };
  } catch {
    return {};
  }
}

/** The market ids of the Skills OhMyGame installed from the market, anywhere. */
export function installedIds(home: string): Set<string> {
  try {
    return new Set(Object.values(readRecords(home).places).flatMap((place) => Object.values(place).flatMap((record) => (record.id ? [record.id] : []))));
  } catch {
    return new Set();
  }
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

/** Installs `skills` at `place`; a Skill already there of a name goes only with `replace`. Nothing is installed when one can't be. */
export function install(home: string, place: Place, staged: Staged, skills: FoundSkill[], replace: boolean): string[] {
  const folder = placeFolder(home, place);
  const there = skills.filter((skill) => existsSync(path.join(folder, skill.name)));
  if (there.length && !replace) throw new EngineError("conflict", `${there.map((skill) => skill.name).join(", ")} ${there.length === 1 ? "is" : "are"} already installed there`, { next: "add --replace to replace" });
  const records = readRecords(home);
  mkdirSync(folder, { recursive: true });
  for (const skill of skills) {
    // Copied beside it first, so a Skill is either the old one or the whole new one.
    const temporary = path.join(folder, `.ohmygame-staging-${randomBytes(4).toString("hex")}`);
    cpSync(skill.folder, temporary, { recursive: true });
    const installedFolder = path.join(folder, skill.name);
    rmSync(installedFolder, { recursive: true, force: true });
    renameSync(temporary, installedFolder);
    const sha256 = skill.id ? hashSkillFolder(installedFolder) : undefined;
    (records.places[placeKey(place)] ??= {})[skill.name] = { source: staged.source, ...(skill.id ? { id: skill.id, version: skill.version!, ...(sha256 ? { sha256 } : {}) } : {}), at: new Date().toISOString() };
  }
  writeRecords(home, records);
  return skills.map((skill) => path.join(folder, skill.name));
}

/** Removes an installed Skill and its record. */
export function remove(home: string, place: Place, name: string): string {
  const folder = path.join(placeFolder(home, place), name);
  if (!SKILL_NAME.test(name) || !existsSync(path.join(folder, "SKILL.md"))) throw new EngineError("not_found", `No Skill ${name} ${place.scope === "global" ? "for every project" : "in this project"}`, { next: "omg skill list" });
  rmSync(folder, { recursive: true, force: true });
  try {
    const records = readRecords(home);
    if (records.places[placeKey(place)]?.[name]) {
      delete records.places[placeKey(place)]![name];
      writeRecords(home, records);
    }
  } catch {
    // A record OhMyGame can't read stays as it is.
  }
  return folder;
}

/** Moves a Skill from one place to another with its record; one of the name there goes only with `replace`. */
export function move(home: string, from: Place, to: Place, name: string, replace: boolean): string {
  const source = path.join(placeFolder(home, from), name);
  if (!SKILL_NAME.test(name) || !existsSync(path.join(source, "SKILL.md"))) throw new EngineError("not_found", `No Skill ${name} ${from.scope === "global" ? "for every project" : "in this project"}`, { next: "omg skill list" });
  const folder = placeFolder(home, to);
  const target = path.join(folder, name);
  if (existsSync(target) && !replace) throw new EngineError("conflict", `${name} is already there`, { next: "add --replace to replace it" });
  mkdirSync(folder, { recursive: true });
  // Copied beside it first, so the one there is either the old one or the whole moved one.
  const temporary = path.join(folder, `.ohmygame-staging-${randomBytes(4).toString("hex")}`);
  cpSync(source, temporary, { recursive: true, verbatimSymlinks: true });
  rmSync(target, { recursive: true, force: true });
  renameSync(temporary, target);
  rmSync(source, { recursive: true, force: true });
  try {
    const records = readRecords(home);
    const record = records.places[placeKey(from)]?.[name];
    if (record) delete records.places[placeKey(from)]![name];
    if (record) (records.places[placeKey(to)] ??= {})[name] = record;
    else delete records.places[placeKey(to)]?.[name];
    writeRecords(home, records);
  } catch {
    // A record OhMyGame can't read stays as it is.
  }
  return target;
}
