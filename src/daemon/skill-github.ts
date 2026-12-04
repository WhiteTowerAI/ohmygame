import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { SKILL_ARCHIVE_MAX_ENTRIES, type PublishSkillsResult } from "../shared/skills.js";
import { mapConcurrent } from "./map-concurrent.js";
import { alreadyExists, gitBlob, GitHubError, type GitHubAccount, type GitHubApi } from "./plugin-github.js";
import { parseSkillMetadata } from "./skill-metadata.js";

// "Publish to Discover" on a Skill's page. The person's own Skills go to a
// public repository of their GitHub account, signed in as the Plugin Builder
// signs in: one Skill as the repository `<name>`, its files at the top, or
// several as a collection in a repository they name, each in
// `skills/<name>/`, under a README with the collection's title and paragraph
// and an optional cover. The repository gets the topic the Skills index
// searches for and a release tagged with a hash of what was published, so
// publishing again unchanged does nothing. The index lists it within half an
// hour, as `ohmygame-skills`' `src/community.ts` reads it. The local Skills
// stay as they are. See docs/skills.md.

const TOPIC = "ohmygame-skill";
/** `ohmygame-skills`' `SKILL_MAX_BYTES`: a Skill's files, together. */
const SKILL_MAX_BYTES = 20 * 1024 * 1024;
const DESCRIPTION_MAX_LENGTH = 1024;
/** A collection's cover. */
export const SKILL_COVER_MAX_BYTES = 5 * 1024 * 1024;
/** Folders an install leaves out, as hidden files are. */
const LEFT_OUT = new Set(["__MACOSX", "node_modules"]);

export interface SkillToPublish {
  name: string;
  folder: string;
}

export interface SkillCollectionToPublish {
  /** The repository's name. */
  repository: string;
  title: string;
  description: string;
  cover?: { bytes: Buffer; extension: string };
}

interface PublishedFile {
  path: string;
  bytes: Buffer;
  mode: "100644" | "100755";
}

/**
 * Publishes `skills`, one, or several as `collection`. `others` names the
 * Skills beside them, which they may not link to unless they go too.
 */
export async function publishSkills(account: GitHubAccount, skills: readonly SkillToPublish[], collection: SkillCollectionToPublish | undefined,
  others: readonly string[]): Promise<PublishSkillsResult> {
  if (skills.length > 1 !== Boolean(collection)) throw new GitHubError("Several Skills are published as a collection, one alone.", 400);
  if (collection) {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(collection.repository) || /^\.\.?$/.test(collection.repository))
      throw new GitHubError("A repository's name has letters, digits, '.', '-' and '_'.", 400);
    if (!collection.title.trim()) throw new GitHubError("Give the collection a title.", 400);
  }
  const chosen = new Set(skills.map((skill) => skill.name));
  const nearby = new Set(others);
  const files: PublishedFile[] = [];
  for (const skill of skills) files.push(...await skillFiles(skill, collection ? `skills/${skill.name}/` : "", chosen, nearby));
  if (collection) {
    files.push({ path: "README.md", bytes: Buffer.from(readme(collection, skills, files)), mode: "100644" });
    if (collection.cover) files.push({ path: `cover.${collection.cover.extension}`, bytes: collection.cover.bytes, mode: "100644" });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.path}\0${file.mode}\0${gitBlob(file.bytes)}\n`);
  const tag = hash.digest("hex").slice(0, 12);
  const one = collection ? undefined : skills[0]!.name;
  const description = collection ? collection.description : await skillDescription(skills[0]!);
  return account.session((github, wait) => publish(github, wait, { name: collection?.repository ?? one!, one, description, files, tag, cover: Boolean(collection?.cover) }));
}

async function publish(github: GitHubApi, wait: (ms: number) => Promise<unknown>, { name, one, description, files, tag, cover }: {
  name: string;
  /** The Skill, when the repository is one. */
  one: string | undefined;
  description: string;
  files: PublishedFile[];
  tag: string;
  cover: boolean;
}): Promise<PublishSkillsResult> {
  const login = String((await github.ok("GET", "/user")).login);
  const publisher = login.toLowerCase();
  const id = `${publisher}/${one ?? slug(name)}`;
  const taken = () => new GitHubError(`Your GitHub account already has a repository named ${name} that isn't ${one ? "this Skill" : "these Skills"}. Pick another name, or rename it on GitHub.`, 409);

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
    if (latest.status === 200 && (latest.data.tag_name === tag || String(latest.data.tag_name).startsWith(`${tag}-`)))
      return { id, repository: String(repository.html_url), unchanged: true };
  } else if (head.status !== 404 && head.status !== 409) github.check("GET", `${repo}/git/ref/heads/${branch}`, head);
  else if (!topics.includes(TOPIC)) await github.ok("PUT", `${repo}/topics`, { names: [...topics, TOPIC] });

  // Only the contents API writes to an empty repository. A Skill's SKILL.md goes first, so a publish
  // stopped after it finds the repository its own.
  const first = files.find((file) => file.path === "SKILL.md") ?? files[0]!;
  parent ??= String((await github.ok("PUT", `${repo}/contents/${first.path.split("/").map(encodeURIComponent).join("/")}`,
    { message: `Publish ${tag}`, content: first.bytes.toString("base64") })).commit.sha);
  const tree = await mapConcurrent(files, 4, async (file) => {
    // For a few seconds after an empty repository's first commit, GitHub still calls it empty.
    let sent = await github.request("POST", `${repo}/git/blobs`, { content: file.bytes.toString("base64"), encoding: "base64" });
    for (let attempt = 0; sent.status === 409 && attempt < 15; attempt++) {
      await wait(2000);
      sent = await github.request("POST", `${repo}/git/blobs`, { content: file.bytes.toString("base64"), encoding: "base64" });
    }
    return { path: file.path, mode: file.mode, type: "blob", sha: String(github.check("POST", `${repo}/git/blobs`, sent).sha) };
  });
  // On the last commit's tree: what was published before and isn't now goes. Files added on GitHub that
  // aren't the Skills', such as a license or a workflow, stay; so does a collection's cover when there's no new one.
  const base = String((await github.ok("GET", `${repo}/git/commits/${parent}`)).tree.sha);
  const listed = (await github.ok("GET", `${repo}/git/trees/${base}?recursive=1`)).tree as { path: string; type: string; mode: string }[];
  const held = new Set(files.map((file) => file.path));
  const published = (file: string) => one
    ? !file.split("/").some((part) => part.startsWith(".")) && !/^(?:LICEN[CS]E|COPYING)(?:\.[^/]*)?$/i.test(file)
    : file.startsWith("skills/") || file === "README.md" || (cover && /^cover\.[^/]+$/i.test(file));
  const gone = listed.filter((item) => item.type === "blob" && published(item.path) && !held.has(item.path))
    .map((item) => ({ path: item.path, mode: item.mode, type: "blob", sha: null }));
  const treeSha = String((await github.ok("POST", `${repo}/git/trees`, { base_tree: base, tree: [...tree, ...gone] })).sha);
  const commit = String((await github.ok("POST", `${repo}/git/commits`, { message: `Publish ${tag}`, tree: treeSha, parents: [parent] })).sha);
  await github.ok("PATCH", `${repo}/git/refs/heads/${branch}`, { sha: commit });

  // The same files published again after others need a tag of their own.
  let released = tag;
  for (let count = 2; ; count++) {
    const found = await github.request("GET", `${repo}/git/ref/tags/${released}`);
    if (found.status === 404) break;
    github.check("GET", `${repo}/git/ref/tags/${released}`, found);
    if (count > 20) throw new GitHubError(`The repository already has too many tags named ${tag}.`, 409);
    released = `${tag}-${count}`;
  }
  const release = await github.ok("POST", `${repo}/releases`, { tag_name: released, target_commitish: commit, name: released });
  return { id, repository: String(repository.html_url), release: String(release.html_url) };
}

/** A Skill's files, under `prefix`, once it is checked as the index checks it. */
async function skillFiles(skill: SkillToPublish, prefix: string, chosen: ReadonlySet<string>, nearby: ReadonlySet<string>): Promise<PublishedFile[]> {
  let metadata: ReturnType<typeof parseSkillMetadata>;
  try {
    metadata = parseSkillMetadata(await readFile(path.join(skill.folder, "SKILL.md"), "utf8"));
  } catch {
    throw new GitHubError(`${skill.name}: its SKILL.md frontmatter isn't valid YAML.`, 400);
  }
  if (metadata.name !== skill.name) throw new GitHubError(`${skill.name}: its SKILL.md names it ${metadata.name ?? "nothing"}; it must name it ${skill.name}.`, 400);
  if (!metadata.description) throw new GitHubError(`${skill.name}: its SKILL.md has no description.`, 400);
  if (metadata.description.length > DESCRIPTION_MAX_LENGTH) throw new GitHubError(`${skill.name}: its description is longer than ${DESCRIPTION_MAX_LENGTH} characters.`, 400);
  const files: PublishedFile[] = [];
  let size = 0;
  const walk = async (folder: string, relative: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || LEFT_OUT.has(entry.name)) continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(file, `${relative}${entry.name}/`);
      else if (entry.isFile()) {
        const bytes = await readFile(file);
        size += bytes.length;
        if (size > SKILL_MAX_BYTES || files.length >= SKILL_ARCHIVE_MAX_ENTRIES)
          throw new GitHubError(`${skill.name} is larger than Discover takes: ${SKILL_MAX_BYTES / 1024 / 1024} MB and ${SKILL_ARCHIVE_MAX_ENTRIES} files.`, 400);
        files.push({ path: `${prefix}${relative}${entry.name}`, bytes, mode: (await stat(file)).mode & 0o111 ? "100755" : "100644" });
      }
    }
  };
  await walk(skill.folder, "");
  // A link to a Skill beside it reaches it only when it is published too.
  const missing = new Set<string>();
  for (const file of files) {
    if (!file.path.toLowerCase().endsWith(".md")) continue;
    for (const [, other] of file.bytes.toString("utf8").matchAll(/\.\.\/([a-z0-9]+(?:-[a-z0-9]+)*)\//g))
      if (other !== skill.name && nearby.has(other!) && !chosen.has(other!)) missing.add(other!);
  }
  if (missing.size) throw new GitHubError(`${skill.name} uses files of ${[...missing].join(", ")}. Publish ${missing.size > 1 ? "them" : "it"} with it.`, 400);
  return files;
}

async function skillDescription(skill: SkillToPublish): Promise<string> {
  return parseSkillMetadata(await readFile(path.join(skill.folder, "SKILL.md"), "utf8")).description ?? "";
}

/** A collection's page: its title and paragraph, which the index shows, then its Skills. Without a paragraph, the index takes the repository's description. */
function readme(collection: SkillCollectionToPublish, skills: readonly SkillToPublish[], files: readonly PublishedFile[]): string {
  const description = (name: string) => parseSkillMetadata(files.find((file) => file.path === `skills/${name}/SKILL.md`)!.bytes.toString("utf8")).description ?? "";
  const paragraph = collection.description.replace(/\s+/g, " ").trim();
  return [
    `# ${collection.title.replace(/\s+/g, " ").trim()}`,
    ...(paragraph ? [paragraph] : []),
    "## Skills",
    skills.map((skill) => `- [\`${skill.name}\`](skills/${skill.name}/SKILL.md): ${description(skill.name).replace(/\s+/g, " ")}`).join("\n"),
  ].join("\n\n") + "\n";
}

/** `ohmygame-skills`' `src/index-v2.ts`: a repository's name as a collection's id. */
function slug(repository: string): string {
  return repository.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "") || "skills";
}

function skillName(content: unknown): string | undefined {
  try {
    return parseSkillMetadata(Buffer.from(String(content), "base64").toString("utf8")).name;
  } catch {
    return undefined;
  }
}
