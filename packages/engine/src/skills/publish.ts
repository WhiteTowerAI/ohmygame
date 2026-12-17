// Publishing the person's own Skills to the Skills market (`omg skill publish`), as OhMyGame's "Publish to
// Discover": from their GitHub account (github/account.ts), one Skill as the public repository `<name>` with its
// files at the top, or several as a collection in a repository they name, each in `skills/<name>/`, under a README
// with the collection's title and paragraph and an optional cover. The repository gets the topic the market's index
// searches for and a release tagged with a hash of what was published, so publishing again unchanged does nothing.
// The market lists it within half an hour as `<login>/<name>`. All through GitHub's REST API, no git.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import type { GitHubApi } from "../github/account.ts";
import { alreadyExists, commitFiles, gitBlob, type RepositoryFile } from "../github/commit.ts";
import { readSkillText, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";

export const TOPIC = "ohmygame-skill";
/** The market's limit on a Skill's files, together. */
const SKILL_MAX_BYTES = 20 * 1024 * 1024;
const SKILL_MAX_FILES = 5_000;
const DESCRIPTION_MAX = 1024;
export const COVER_MAX_BYTES = 5 * 1024 * 1024;
/** Folders an install leaves out, as hidden files are. */
const LEFT_OUT = new Set(["__MACOSX", "node_modules"]);
export const REPOSITORY_NAME = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

export interface SkillToPublish {
  name: string;
  folder: string;
}

export interface PublishCover {
  bytes: Buffer;
  extension: string;
}

export interface Collection {
  /** The repository's name. */
  repository: string;
  title: string;
  description: string;
}

export interface PublishOptions {
  cover?: PublishCover;
  categories?: string[];
}

export interface Published {
  /** The market id it gets. */
  id: string;
  repository: string;
  /** The new release's page; absent when nothing changed. */
  release?: string;
  unchanged?: true;
}

type PublishedFile = RepositoryFile;

/** What `publish` would send: checked as the market's index checks a Skill. `others` are the Skills beside them, which they may link to only if those go too. */
export function prepare(skills: readonly SkillToPublish[], collection: Collection | undefined, others: readonly string[], options?: PublishOptions): { files: PublishedFile[]; tag: string; description: string } {
  if (skills.length > 1 !== Boolean(collection)) throw new EngineError("invalid_input", "Several Skills are published as a collection (--repository and --title), one alone");
  if (collection) {
    if (!REPOSITORY_NAME.test(collection.repository)) throw new EngineError("invalid_input", "A repository's name has letters, digits, '.', '-' and '_'");
    if (!collection.title.trim()) throw new EngineError("invalid_input", "Give the collection a title (--title)");
  }
  const categories = options?.categories?.length ? validateCategories(options.categories) : undefined;
  const chosen = new Set(skills.map((skill) => skill.name));
  const nearby = new Set(others);
  const files: PublishedFile[] = [];
  for (const skill of skills) files.push(...skillFiles(skill, collection ? `skills/${skill.name}/` : "", chosen, nearby, categories));
  if (collection) {
    files.push({ path: "README.md", bytes: Buffer.from(readme(collection, skills, files)), mode: "100644" });
  }
  if (options?.cover) {
    for (let at = files.length - 1; at >= 0; at--) {
      if (/^cover\.[^/]+$/i.test(files[at]!.path)) files.splice(at, 1);
    }
    files.push({ path: `cover.${options.cover.extension}`, bytes: options.cover.bytes, mode: "100644" });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.path}\0${file.mode}\0${gitBlob(file.bytes)}\n`);
  const description = collection ? collection.description : (readSkillText(readFileSync(path.join(skills[0]!.folder, "SKILL.md"), "utf8"))?.description ?? "");
  return { files, tag: hash.digest("hex").slice(0, 12), description };
}

/** Publishes `skills`, one, or several as `collection`, with the person's GitHub. */
export async function publish(
  github: GitHubApi,
  skills: readonly SkillToPublish[],
  collection: Collection | undefined,
  others: readonly string[],
  options?: PublishOptions,
  wait = (ms: number) => new Promise((done) => setTimeout(done, ms)),
): Promise<Published> {
  const { files, tag, description } = prepare(skills, collection, others, options);
  const one = collection ? undefined : skills[0]!.name;
  const name = collection?.repository ?? one!;
  const login = String((await github.ok("GET", "/user")).login);
  const publisher = login.toLowerCase();
  const id = `${publisher}/${one ?? slug(name)}`;
  const taken = () => new EngineError("conflict", `Your GitHub account already has a repository named ${name} that isn't ${one ? "this Skill" : "these Skills"}. Pick another name, or rename it on GitHub.`);

  // The repository, or a new one, with the topic the index searches for.
  const repo = `/repos/${login}/${name}`;
  let found = await github.request("GET", repo);
  const created = found.status === 404;
  if (created) {
    const about = description.replace(/\s+/g, " ").trim().slice(0, 350);
    found = await github.request("POST", "/user/repos", { name, ...(about ? { description: about } : {}), private: false });
    // A private repository, which the token can't see, has the name.
    if (found.status === 422 && alreadyExists(found.data)) throw taken();
  }
  const repository = created ? github.check("POST", "/user/repos", found) : github.check("GET", repo, found);
  if (repository.fork || repository.private || String(repository.full_name).toLowerCase() !== `${publisher}/${name.toLowerCase()}`) throw taken();
  const topics: string[] = Array.isArray(repository.topics) ? repository.topics : [];
  const branch = String(repository.default_branch);
  // An empty repository has no branch yet: GitHub answers 409, or 404.
  const head = await github.request("GET", `${repo}/git/ref/heads/${branch}`);
  let parent: string | undefined;
  if (head.status === 200) {
    parent = String(head.data.object.sha);
    // One Skill's repository has it at the top; a collection's has the topic, and no Skill at the top.
    const top = await github.request("GET", `${repo}/contents/SKILL.md?ref=${parent}`);
    if (top.status !== 404) github.check("GET", `${repo}/contents/SKILL.md`, top);
    if (one ? skillName(top.data?.content) !== one : top.status !== 404 || !topics.includes(TOPIC)) throw taken();
    // A topic taken off on GitHub comes back, even when nothing else changed.
    if (!topics.includes(TOPIC)) await github.ok("PUT", `${repo}/topics`, { names: [...topics, TOPIC] });
    const latest = await github.request("GET", `${repo}/releases/latest`);
    if (latest.status === 200 && (latest.data.tag_name === tag || String(latest.data.tag_name).startsWith(`${tag}-`))) return { id, repository: String(repository.html_url), unchanged: true };
  } else if (head.status !== 404 && head.status !== 409) github.check("GET", `${repo}/git/ref/heads/${branch}`, head);
  else if (!topics.includes(TOPIC)) await github.ok("PUT", `${repo}/topics`, { names: [...topics, TOPIC] });

  // A Skill's SKILL.md goes first, so a publish stopped after it finds the repository its own. Files added on GitHub
  // that aren't the Skills', such as a license or a workflow, stay; so does an existing cover when there's no new one.
  const hasRootCover = Boolean(options?.cover) || files.some((file) => /^cover\.[^/]+$/i.test(file.path));
  const ours = (file: string) =>
    one
      ? !file.split("/").some((part) => part.startsWith(".")) && !/^(?:LICEN[CS]E|COPYING)(?:\.[^/]*)?$/i.test(file) && (hasRootCover || !/^cover\.[^/]+$/i.test(file))
      : file.startsWith("skills/") || file === "README.md" || (Boolean(options?.cover) && /^cover\.[^/]+$/i.test(file));
  const commit = await commitFiles(github, repo, branch, parent, files, `Publish ${tag}`, ours, files.find((file) => file.path === "SKILL.md") ?? files[0]!, wait);

  // The same files published again after others need a tag of their own.
  let released = tag;
  for (let count = 2; ; count++) {
    const there = await github.request("GET", `${repo}/git/ref/tags/${released}`);
    if (there.status === 404) break;
    github.check("GET", `${repo}/git/ref/tags/${released}`, there);
    if (count > 20) throw new EngineError("conflict", `The repository already has too many tags named ${tag}`);
    released = `${tag}-${count}`;
  }
  const release = await github.ok("POST", `${repo}/releases`, { tag_name: released, target_commitish: commit, name: released });
  return { id, repository: String(repository.html_url), release: String(release.html_url) };
}

function validateCategories(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const item of raw) {
    const id = item.trim();
    if (!SKILL_NAME.test(id) || id.length > SKILL_NAME_MAX) throw new EngineError("invalid_input", `Category "${item}" must be lowercase letters, digits, and hyphens`);
    seen.add(id);
  }
  return [...seen];
}

/** Sets `metadata.ohmygame-categories` in a validated SKILL.md front matter without disturbing other fields or body. */
function withCategories(text: string, categories: readonly string[]): string {
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text);
  if (!match) return text;
  const eol = match[1]!.includes("\r\n") ? "\r\n" : "\n";
  const lines = match[2]!.split(/\r?\n/);
  const joined = categories.join(" ");
  const metaAt = lines.findIndex((line) => /^metadata:\s*(?:\{\}\s*)?(?:#.*)?$/.test(line));
  if (metaAt >= 0) {
    lines[metaAt] = "metadata:";
    let end = metaAt + 1;
    let existing = -1;
    let existingEnd = -1;
    let entryIndent: string | undefined;
    while (end < lines.length && (lines[end]!.trim() === "" || lines[end]!.trim().startsWith("#") || /^[ \t]+/.test(lines[end]!))) {
      const keyMatch = /^([ \t]+)([A-Za-z0-9_.-]+):/.exec(lines[end]!);
      if (keyMatch && (!entryIndent || keyMatch[1]!.length <= entryIndent.length)) {
        entryIndent ??= keyMatch[1]!;
        if (existing >= 0 && existingEnd < 0) existingEnd = end;
        if (keyMatch[2] === "ohmygame-categories") existing = end;
      }
      end++;
    }
    const indent = entryIndent ?? "  ";
    if (existing >= 0) lines.splice(existing, (existingEnd >= 0 ? existingEnd : end) - existing, `${indent}ohmygame-categories: ${joined}`);
    else lines.splice(metaAt + 1, 0, `${indent}ohmygame-categories: ${joined}`);
  } else {
    lines.push("metadata:", `  ohmygame-categories: ${joined}`);
  }
  return `${match[1]}${lines.join(eol)}${match[3]}${text.slice(match[0].length)}`;
}

/** A Skill's files, under `prefix`, once it is checked as the market's index checks it. */
function skillFiles(skill: SkillToPublish, prefix: string, chosen: ReadonlySet<string>, nearby: ReadonlySet<string>, categories?: readonly string[]): PublishedFile[] {
  const rawSkillMd = readFileSync(path.join(skill.folder, "SKILL.md"), "utf8");
  const read = readSkillText(rawSkillMd);
  if (read?.name !== skill.name) throw new EngineError("invalid_input", `${skill.name}: its SKILL.md names it ${read?.name ?? "nothing"}; it must name it ${skill.name}`);
  if (!read.description) throw new EngineError("invalid_input", `${skill.name}: its SKILL.md has no description`);
  if (read.description.length > DESCRIPTION_MAX) throw new EngineError("invalid_input", `${skill.name}: its description is longer than ${DESCRIPTION_MAX} characters`);
  const files: PublishedFile[] = [];
  let size = 0;
  const walk = (folder: string, relative: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith(".") || LEFT_OUT.has(entry.name)) continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(file, `${relative}${entry.name}/`);
      else if (entry.isFile()) {
        const isRootSkillMd = relative === "" && entry.name === "SKILL.md";
        const bytes = isRootSkillMd && categories?.length ? Buffer.from(withCategories(rawSkillMd, categories)) : readFileSync(file);
        size += bytes.length;
        if (size > SKILL_MAX_BYTES || files.length >= SKILL_MAX_FILES) throw new EngineError("invalid_input", `${skill.name} is larger than the market takes: 20 MB and 5,000 files`);
        files.push({ path: `${prefix}${relative}${entry.name}`, bytes, mode: statSync(file).mode & 0o111 ? "100755" : "100644" });
      }
    }
  };
  walk(skill.folder, "");
  // A link to a Skill beside it reaches it only when it is published too.
  const missing = new Set<string>();
  for (const file of files) {
    if (!file.path.toLowerCase().endsWith(".md")) continue;
    for (const [, other] of file.bytes.toString("utf8").matchAll(/\.\.\/([a-z0-9]+(?:-[a-z0-9]+)*)\//g)) if (other !== skill.name && nearby.has(other!) && !chosen.has(other!)) missing.add(other!);
  }
  if (missing.size) throw new EngineError("invalid_input", `${skill.name} uses files of ${[...missing].join(", ")}. Publish ${missing.size > 1 ? "them" : "it"} with it.`);
  return files;
}

/** A collection's page: its title and paragraph, which the index shows, then its Skills. */
function readme(collection: Collection, skills: readonly SkillToPublish[], files: readonly PublishedFile[]): string {
  const description = (name: string) => readSkillText(files.find((file) => file.path === `skills/${name}/SKILL.md`)!.bytes.toString("utf8"))?.description ?? "";
  const paragraph = collection.description.replace(/\s+/g, " ").trim();
  return (
    [
      `# ${collection.title.replace(/\s+/g, " ").trim()}`,
      ...(paragraph ? [paragraph] : []),
      "## Skills",
      skills.map((skill) => `- [\`${skill.name}\`](skills/${skill.name}/SKILL.md): ${description(skill.name).replace(/\s+/g, " ")}`).join("\n"),
    ].join("\n\n") + "\n"
  );
}

/** The market index's id for a collection's repository. */
export function slug(repository: string): string {
  return (
    repository
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64)
      .replace(/-+$/, "") || "skills"
  );
}

function skillName(content: unknown): string | undefined {
  try {
    return readSkillText(Buffer.from(String(content), "base64").toString("utf8"))?.name;
  } catch {
    return undefined;
  }
}
