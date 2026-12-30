// Publishing the person's own Skills to the Skills market (`omg skill publish`), as OhMyGame's "Publish to
// Discover": from their GitHub account (github/account.ts), one Skill as the public repository `<name>` with its
// files at the top, or several as a collection in a repository they name, each in `skills/<name>/`, under a README
// with the collection's title and paragraph and an optional cover. The repository gets the topic the market's index
// searches for and a human-readable date-based Release (`YYYY.MM.DD`, or `YYYY.MM.DD-2` on same-day republish) with
// factual change notes; idempotency compares the repository's managed Git tree directly rather than coupling to tags,
// so publishing unchanged content is always a no-op. The market lists it within half an hour as `<login>/<name>`.
// All through GitHub's REST API, no git.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import type { GitHubApi } from "../github/account.ts";
import { alreadyExists, commitFiles, type CommitTree, gitBlob, isValidRepositoryName, readCommitTree, type RepositoryFile, type TreeBlob } from "../github/commit.ts";
import { parseFlowMetadataEntries, readSkillText, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";

export const TOPIC = "ohmygame-skill";
/** The market's limit on a Skill's files, together. */
const SKILL_MAX_BYTES = 20 * 1024 * 1024;
const SKILL_MAX_FILES = 5_000;
const DESCRIPTION_MAX = 1024;
const MAX_RELEASE_CHANGE_LINES = 20;
/** Folders an install leaves out, as hidden files are. */
const LEFT_OUT = new Set(["__MACOSX", "node_modules"]);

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
  /** The new release's Git tag (e.g. `2026.12.30`); absent when nothing changed. */
  tag?: string;
  /** The new release's page; absent when nothing changed. */
  release?: string;
  unchanged?: true;
}

type PublishedFile = RepositoryFile;
type ManagedEntry = { mode: string; sha: string };

export interface PreparedPublish {
  files: PublishedFile[];
  description: string;
  releaseTitle: string;
  displayVersion?: string;
  skills: SkillToPublish[];
}

/** UTC calendar date tag (`YYYY.MM.DD`), used as the human-readable GitHub Release tag. */
export function utcDateTag(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${year}.${month}.${day}`;
}

/** What `publish` would send: checked as the market's index checks a Skill. `others` are the Skills beside them, which they may link to only if those go too. */
export function prepare(skills: readonly SkillToPublish[], collection: Collection | undefined, others: readonly string[], options?: PublishOptions): PreparedPublish {
  if (skills.length > 1 !== Boolean(collection)) throw new EngineError("invalid_input", "Several Skills are published as a collection (--repository and --title), one alone");
  if (collection) {
    if (!isValidRepositoryName(collection.repository)) throw new EngineError("invalid_input", "A repository's name has letters, digits, '.', '-' and '_'");
    if (!collection.title.trim()) throw new EngineError("invalid_input", "Give the collection a title (--title)");
  }
  const categories = options?.categories?.length ? validateCategories(options.categories) : undefined;
  // Sort deterministically by Skill name so selection order never causes spurious collection README diffs.
  const orderedSkills = [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const chosen = new Set(orderedSkills.map((skill) => skill.name));
  const nearby = new Set(others);
  const files: PublishedFile[] = [];
  for (const skill of orderedSkills) files.push(...skillFiles(skill, collection ? `skills/${skill.name}/` : "", chosen, nearby, categories));
  if (collection) {
    files.push({ path: "README.md", bytes: Buffer.from(readme(collection, orderedSkills, files)), mode: "100644" });
  }
  if (options?.cover) {
    for (let at = files.length - 1; at >= 0; at--) {
      if (/^cover\.[^/]+$/i.test(files[at]!.path)) files.splice(at, 1);
    }
    files.push({ path: `cover.${options.cover.extension}`, bytes: options.cover.bytes, mode: "100644" });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const preparedSingle = collection ? undefined : files.find((file) => file.path === "SKILL.md");
  const singleMeta = preparedSingle ? readSkillText(preparedSingle.bytes.toString("utf8")) : undefined;
  const description = collection ? collection.description : (singleMeta?.description ?? "");
  const releaseTitle = collection ? collection.title.replace(/\s+/g, " ").trim() : (singleMeta?.displayName?.en ?? orderedSkills[0]!.name);
  return {
    files,
    description,
    releaseTitle,
    ...(singleMeta?.displayVersion ? { displayVersion: singleMeta.displayVersion } : {}),
    skills: orderedSkills,
  };
}

function managedFromBlobs(blobs: readonly TreeBlob[], ours: (file: string) => boolean): Map<string, ManagedEntry> {
  const out = new Map<string, ManagedEntry>();
  for (const blob of blobs) {
    if (ours(blob.path)) out.set(blob.path, { mode: blob.mode, sha: blob.sha });
  }
  return out;
}

function managedFromFiles(files: readonly PublishedFile[]): Map<string, ManagedEntry> {
  const out = new Map<string, ManagedEntry>();
  for (const file of files) out.set(file.path, { mode: file.mode, sha: gitBlob(file.bytes) });
  return out;
}

function sameManaged(a: ReadonlyMap<string, ManagedEntry>, b: ReadonlyMap<string, ManagedEntry>): boolean {
  if (a.size !== b.size) return false;
  for (const [file, entry] of a) {
    const other = b.get(file);
    if (!other || other.sha !== entry.sha || other.mode !== entry.mode) return false;
  }
  return true;
}

const formatVersionLabel = (version: string) => (/^\d/.test(version) ? `v${version}` : version);

/** Dereferences a Git ref object (lightweight commit or annotated tag) to its target commit SHA. */
async function dereferenceTagObject(github: GitHubApi, repo: string, object: { type?: string; sha?: string } | undefined): Promise<string | undefined> {
  let obj = object;
  for (let hops = 0; hops < 3 && obj?.type === "tag" && obj.sha; hops++) {
    const tagObj = await github.ok("GET", `${repo}/git/tags/${obj.sha}`);
    obj = tagObj.object as { type?: string; sha?: string } | undefined;
  }
  return typeof obj?.sha === "string" ? obj.sha : undefined;
}

/** Resolves a GitHub tag name (lightweight or annotated) to its target commit SHA. */
async function resolveTagCommit(github: GitHubApi, repo: string, tag: string): Promise<string | undefined> {
  const ref = await github.request("GET", `${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
  if (ref.status === 404) return undefined;
  const checked = github.check("GET", `${repo}/git/ref/tags/${tag}`, ref);
  return dereferenceTagObject(github, repo, checked.object as { type?: string; sha?: string } | undefined);
}

/** Formats human-readable release notes from deterministic file or collection diffs. */
function buildReleaseNotes({
  collection,
  description,
  files,
  skills,
  previousManaged,
  previousTag,
  released,
  repoUrl,
}: {
  collection: Collection | undefined;
  description: string;
  files: readonly PublishedFile[];
  skills: readonly SkillToPublish[];
  previousManaged: ReadonlyMap<string, ManagedEntry> | undefined;
  previousTag: string | undefined;
  released: string;
  repoUrl: string;
}): string {
  const blocks: string[] = [];
  const summary = description.replace(/\s+/g, " ").trim();
  if (summary) blocks.push(summary);

  if (collection) {
    const skillLines = skills.map((skill) => {
      const file = files.find((each) => each.path === `skills/${skill.name}/SKILL.md`);
      const meta = file ? readSkillText(file.bytes.toString("utf8")) : undefined;
      const ver = meta?.displayVersion ? ` (${formatVersionLabel(meta.displayVersion)})` : "";
      const about = (meta?.description ?? "").replace(/\s+/g, " ").trim();
      return `- \`${skill.name}\`${ver}${about ? `: ${about}` : ""}`;
    });
    blocks.push(`### Skills\n\n${skillLines.join("\n")}`);
  }

  const desired = managedFromFiles(files);
  const changes: string[] = [];
  if (!previousManaged) {
    changes.push(collection ? `- Initial release with ${skills.length} Skills.` : `- Initial release (${files.length} file${files.length === 1 ? "" : "s"}).`);
  } else if (collection) {
    const skillNameOf = (filePath: string) => /^skills\/([^/]+)\//.exec(filePath)?.[1];
    const prevBySkill = new Map<string, Map<string, ManagedEntry>>();
    const nextBySkill = new Map<string, Map<string, ManagedEntry>>();
    let readmeChanged = false;
    let coverChanged = false;
    for (const [filePath, entry] of previousManaged) {
      const name = skillNameOf(filePath);
      if (name) {
        let map = prevBySkill.get(name);
        if (!map) prevBySkill.set(name, (map = new Map()));
        map.set(filePath, entry);
      }
    }
    for (const [filePath, entry] of desired) {
      const name = skillNameOf(filePath);
      if (name) {
        let map = nextBySkill.get(name);
        if (!map) nextBySkill.set(name, (map = new Map()));
        map.set(filePath, entry);
      } else if (filePath === "README.md") {
        const prev = previousManaged.get(filePath);
        if (!prev || prev.sha !== entry.sha) readmeChanged = true;
      } else if (/^cover\.[^/]+$/i.test(filePath)) {
        const prev = previousManaged.get(filePath);
        if (!prev || prev.sha !== entry.sha) coverChanged = true;
      }
    }
    const allNames = [...new Set([...prevBySkill.keys(), ...nextBySkill.keys()])].sort();
    for (const name of allNames) {
      const prev = prevBySkill.get(name);
      const next = nextBySkill.get(name);
      if (!prev && next) changes.push(`- Added \`${name}\``);
      else if (prev && !next) changes.push(`- Removed \`${name}\``);
      else if (prev && next && !sameManaged(prev, next)) changes.push(`- Updated \`${name}\``);
    }
    if (coverChanged) changes.push("- Updated cover image");
    if (readmeChanged && changes.length === 0) changes.push("- Updated collection README");
  } else {
    const allPaths = [...new Set([...previousManaged.keys(), ...desired.keys()])].sort();
    const fileChanges: string[] = [];
    for (const filePath of allPaths) {
      const prev = previousManaged.get(filePath);
      const next = desired.get(filePath);
      if (!prev && next) fileChanges.push(`- Added \`${filePath}\``);
      else if (prev && !next) fileChanges.push(`- Removed \`${filePath}\``);
      else if (prev && next && (prev.sha !== next.sha || prev.mode !== next.mode)) fileChanges.push(`- Updated \`${filePath}\``);
    }
    if (fileChanges.length > MAX_RELEASE_CHANGE_LINES) {
      changes.push(...fileChanges.slice(0, MAX_RELEASE_CHANGE_LINES), `- … and ${fileChanges.length - MAX_RELEASE_CHANGE_LINES} more`);
    } else {
      changes.push(...fileChanges);
    }
  }
  if (changes.length) blocks.push(`### Changes\n\n${changes.join("\n")}`);
  if (previousTag) {
    blocks.push(`[Compare changes](${repoUrl}/compare/${encodeURIComponent(previousTag)}...${encodeURIComponent(released)})`);
  }
  return blocks.join("\n\n");
}

/** Lists Skill names currently published in a GitHub collection repository (`skills/<name>/SKILL.md`), or undefined if absent/not a collection. */
export async function remoteCollectionSkills(github: GitHubApi, login: string, repository: string): Promise<string[] | undefined> {
  const repo = `/repos/${login}/${repository}`;
  const found = await github.request("GET", repo);
  if (found.status === 404) return undefined;
  const data = github.check("GET", repo, found);
  const topics: string[] = Array.isArray(data.topics) ? data.topics : [];
  if (data.fork || data.private || !topics.includes(TOPIC)) return undefined;
  const branch = String(data.default_branch ?? "");
  if (!branch) return undefined;
  const head = await github.request("GET", `${repo}/git/ref/heads/${branch}`);
  if (head.status !== 200) return undefined;
  const parent = String(head.data?.object?.sha ?? "");
  if (!parent) return undefined;
  const tree = await readCommitTree(github, repo, parent);
  if (tree.blobs.some((blob) => blob.path === "SKILL.md")) return undefined;
  const names = new Set<string>();
  for (const blob of tree.blobs) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(blob.path);
    if (match?.[1]) names.add(match[1]);
  }
  return [...names].sort();
}

/** Publishes `skills`, one, or several as `collection`, with the person's GitHub. */
export async function publish(
  github: GitHubApi,
  skills: readonly SkillToPublish[],
  collection: Collection | undefined,
  others: readonly string[],
  options?: PublishOptions,
  wait = (ms: number) => new Promise((done) => setTimeout(done, ms)),
  now = () => new Date(),
): Promise<Published> {
  const { files, description, releaseTitle, displayVersion, skills: orderedSkills } = prepare(skills, collection, others, options);
  const one = collection ? undefined : orderedSkills[0]!.name;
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
  const repoUrl = String(repository.html_url);

  // Files added on GitHub that aren't the Skills' (such as a remote-only license, workflows, or a previously uploaded
  // cover when no new one is supplied) stay untouched and are excluded from content comparisons. Files explicitly
  // present in the local Skill snapshot (including a local LICENSE) remain managed consistently across D, HEAD, and R.
  const hasRootCover = Boolean(options?.cover) || files.some((file) => /^cover\.[^/]+$/i.test(file.path));
  const desiredPaths = new Set(files.map((file) => file.path));
  const ours = (file: string) =>
    one
      ? !file.split("/").some((part) => part.startsWith(".")) &&
        (desiredPaths.has(file) || !/^(?:LICEN[CS]E|COPYING)(?:\.[^/]*)?$/i.test(file)) &&
        (hasRootCover || !/^cover\.[^/]+$/i.test(file))
      : file.startsWith("skills/") || file === "README.md" || (Boolean(options?.cover) && /^cover\.[^/]+$/i.test(file));
  const desiredManaged = managedFromFiles(files);

  // An empty repository has no branch yet: GitHub answers 409, or 404.
  const head = await github.request("GET", `${repo}/git/ref/heads/${branch}`);
  let parent: string | undefined;
  let headTree: CommitTree | undefined;
  let sameAsHead = false;
  let previousTag: string | undefined;
  let previousManaged: Map<string, ManagedEntry> | undefined;
  if (head.status === 200) {
    parent = String(head.data.object.sha);
    // One Skill's repository has it at the top; a collection's has the topic, and no Skill at the top.
    const top = await github.request("GET", `${repo}/contents/SKILL.md?ref=${parent}`);
    if (top.status !== 404) github.check("GET", `${repo}/contents/SKILL.md`, top);
    if (one ? skillName(top.data?.content) !== one : top.status !== 404 || !topics.includes(TOPIC)) throw taken();
    // A topic taken off on GitHub comes back, even when nothing else changed.
    if (!topics.includes(TOPIC)) await github.ok("PUT", `${repo}/topics`, { names: [...topics, TOPIC] });

    headTree = await readCommitTree(github, repo, parent, wait);
    const headManaged = managedFromBlobs(headTree.blobs, ours);
    sameAsHead = sameManaged(desiredManaged, headManaged);

    const latest = await github.request("GET", `${repo}/releases/latest`);
    if (latest.status !== 200 && latest.status !== 404) github.check("GET", `${repo}/releases/latest`, latest);
    if (latest.status === 200) {
      previousTag = String(latest.data.tag_name);
      const releaseCommit = await resolveTagCommit(github, repo, previousTag);
      if (releaseCommit === parent) {
        previousManaged = headManaged;
      } else if (releaseCommit) {
        const relTree = await readCommitTree(github, repo, releaseCommit, wait);
        previousManaged = managedFromBlobs(relTree.blobs, ours);
      }
      if (previousManaged && sameAsHead && sameManaged(desiredManaged, previousManaged)) {
        return { id, repository: repoUrl, unchanged: true };
      }
    }
  } else if (head.status !== 404 && head.status !== 409) github.check("GET", `${repo}/git/ref/heads/${branch}`, head);
  else if (!topics.includes(TOPIC)) await github.ok("PUT", `${repo}/topics`, { names: [...topics, TOPIC] });

  // Pick the next unused UTC date tag (`YYYY.MM.DD`, or `YYYY.MM.DD-2` on same-day republish) for the commit message,
  // resuming an orphaned tag on `parent` when an earlier publish was interrupted between tag and Release creation.
  const baseTag = utcDateTag(now());
  let nextCount = 1;
  let existingCommitTag: string | undefined;
  const tagFor = (count: number) => (count === 1 ? baseTag : `${baseTag}-${count}`);
  if (parent) {
    for (; nextCount <= 20; nextCount++) {
      const candidate = tagFor(nextCount);
      const there = await github.request("GET", `${repo}/git/ref/tags/${encodeURIComponent(candidate)}`);
      if (there.status === 404) break;
      const checkedRef = github.check("GET", `${repo}/git/ref/tags/${candidate}`, there);
      if (sameAsHead && !existingCommitTag) {
        const targetCommit = await dereferenceTagObject(github, repo, checkedRef.object as { type?: string; sha?: string } | undefined);
        if (targetCommit === parent) {
          const existingRel = await github.request("GET", `${repo}/releases/tags/${encodeURIComponent(candidate)}`);
          if (existingRel.status === 404) {
            existingCommitTag = candidate;
            break;
          }
          if (existingRel.status !== 200) github.check("GET", `${repo}/releases/tags/${candidate}`, existingRel);
        }
      }
    }
    if (!existingCommitTag && nextCount > 20) throw new EngineError("conflict", `The repository already has too many releases tagged ${baseTag}`);
  }
  const plannedTag = existingCommitTag ?? tagFor(nextCount);

  // Reuse `parent` when its managed tree already matches (e.g. retrying after an interrupted Release creation),
  // otherwise commit the new snapshot with SKILL.md first so an interrupted initial publish still claims the repo.
  const commit =
    parent && sameAsHead
      ? parent
      : await commitFiles(
          github,
          repo,
          branch,
          parent,
          files,
          `Publish ${releaseTitle} (${plannedTag})`,
          ours,
          files.find((file) => file.path === "SKILL.md") ?? files[0]!,
          wait,
          headTree,
        );

  // Atomically create the Git tag ref bound strictly to `commit` before calling POST /releases (GitHub ignores
  // `target_commitish` when a tag already exists). If another publisher raced us for a tag, step to the next suffix.
  let released = plannedTag;
  if (!existingCommitTag) {
    for (let count = nextCount; ; count++) {
      if (count > 20) throw new EngineError("conflict", `The repository already has too many releases tagged ${baseTag}`);
      const candidate = tagFor(count);
      const createdRef = await github.request("POST", `${repo}/git/refs`, { ref: `refs/tags/${candidate}`, sha: commit });
      if (createdRef.status === 201 || createdRef.status === 200) {
        released = candidate;
        break;
      }
      if (createdRef.status === 422 && alreadyExists(createdRef.data)) {
        const ownerCommit = await resolveTagCommit(github, repo, candidate);
        if (ownerCommit === commit) {
          const existingRel = await github.request("GET", `${repo}/releases/tags/${encodeURIComponent(candidate)}`);
          if (existingRel.status === 200) {
            return { id, repository: repoUrl, tag: candidate, release: String(existingRel.data.html_url) };
          }
          if (existingRel.status !== 404) github.check("GET", `${repo}/releases/tags/${candidate}`, existingRel);
          // Tag already points to our exact commit without a Release (interrupted after tag creation): resume it.
          released = candidate;
          break;
        }
        continue;
      }
      github.check("POST", `${repo}/git/refs`, createdRef);
    }
  }

  const releaseName = displayVersion ? `${releaseTitle} ${formatVersionLabel(displayVersion)} · ${released}` : `${releaseTitle} · ${released}`;
  const body = buildReleaseNotes({
    collection,
    description,
    files,
    skills: orderedSkills,
    previousManaged,
    previousTag,
    released,
    repoUrl,
  });
  const createdRelease = await github.request("POST", `${repo}/releases`, {
    tag_name: released,
    target_commitish: commit,
    name: releaseName,
    body,
  });
  if (createdRelease.status === 422 && alreadyExists(createdRelease.data)) {
    const existingRel = await github.ok("GET", `${repo}/releases/tags/${encodeURIComponent(released)}`);
    const ownerCommit = await resolveTagCommit(github, repo, released);
    if (ownerCommit === commit) {
      return { id, repository: repoUrl, tag: released, release: String(existingRel.html_url) };
    }
  }
  const release = github.check("POST", `${repo}/releases`, createdRelease);
  return { id, repository: repoUrl, tag: released, release: String(release.html_url) };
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
  const metaAt = lines.findIndex((line) => /^metadata:\s*(?:\{.*)?(?:#.*)?$/.test(line));
  if (metaAt >= 0) {
    if (/^metadata:\s*\{/.test(lines[metaAt]!)) {
      const flowMatch = /^metadata:\s*\{([\s\S]*)\}\s*(?:#.*)?$/.exec(lines[metaAt]!);
      const flowBody = flowMatch ? flowMatch[1]!.trim() : undefined;
      const parsed = flowMatch ? (flowBody ? parseFlowMetadataEntries(flowBody) : []) : undefined;
      if (!parsed) {
        throw new EngineError("invalid_input", "SKILL.md uses complex inline YAML in `metadata: { ... }`; expand `metadata:` into indented key: value lines before setting categories.");
      }
      const nextEntries = parsed.filter(([key]) => key !== "ohmygame-categories");
      nextEntries.push(["ohmygame-categories", joined]);
      lines.splice(metaAt, 1, "metadata:", ...nextEntries.map(([key, value]) => `  ${key}: ${value}`));
      return `${match[1]}${lines.join(eol)}${match[3]}${text.slice(match[0].length)}`;
    }
    lines[metaAt] = "metadata:";
    let end = metaAt + 1;
    let existing = -1;
    let existingEnd = -1;
    let entryIndent: string | undefined;
    while (end < lines.length && (lines[end]!.trim() === "" || lines[end]!.trim().startsWith("#") || /^[ \t]+/.test(lines[end]!))) {
      const keyMatch = /^([ \t]+)(?:([A-Za-z0-9_.-]+)|"[^"\r\n]+"|'[^'\r\n]+')[ \t]*:/.exec(lines[end]!);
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
