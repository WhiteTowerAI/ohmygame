// Publishing a plugin from its folder (`omg plugin publish`), as OhMyGame's Plugin Builder "Publish to GitHub": from
// the person's GitHub account (github/account.ts), to the public repository `<login>/<name>` with the plugin's files
// at the top, the topic the plugin index searches for, and a release `v<version>` carrying the plugin packed as
// `<name>-<version>.tar.gz`, which `omg plugin add <login>/<repository>` and the index's mirror take. A version is
// published once; a repository of that name that isn't this plugin is left alone. All through GitHub's REST API.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { createTarGz, tarFailure } from "../core/process.ts";
import type { GitHubApi } from "../github/account.ts";
import { alreadyExists, commitFiles, isValidRepositoryName, type RepositoryFile } from "../github/commit.ts";
import { SEMVER_TAG } from "./archive.ts";
import { type Manifest, MANIFEST, validatePluginCategories, wordsIn } from "./manifest.ts";
import { MAX_ARCHIVE_BYTES, TOPIC } from "./market.ts";
import { parseJson } from "../core/stored.ts";

export interface PublishedPlugin {
  /** What the plugin index calls it: `<login>/<name>`. */
  id: string;
  repository: string;
  tag: string;
  release: string;
  /** The packed plugin on the release. */
  asset: string;
}

function readSnapshot(root: string, files: readonly string[], categories?: readonly string[]): RepositoryFile[] {
  return files.map((file) => {
    let bytes = readFileSync(path.join(root, file));
    if (file === MANIFEST && categories) {
      const parsed = parseJson(bytes.toString("utf8")) as Record<string, unknown>;
      bytes = Buffer.from(`${JSON.stringify({ ...parsed, categories }, null, 2)}\n`);
    }
    return {
      path: file,
      bytes,
      mode: statSync(path.join(root, file)).mode & 0o111 ? "100755" : "100644",
    };
  });
}

async function packSnapshot(name: string, files: readonly RepositoryFile[]): Promise<Buffer> {
  const work = mkdtempSync(path.join(os.tmpdir(), "omg-plugin-pack-"));
  try {
    for (const file of files) {
      const target = path.join(work, name, file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.bytes);
      if (file.mode === "100755" && process.platform !== "win32") await chmod(target, 0o755);
    }
    const archive = path.join(work, "plugin.tar.gz");
    const packed = createTarGz(work, archive, [name]);
    if (packed.status !== 0) throw new EngineError("failed", `Packing the plugin failed: ${tarFailure(packed)}`);
    return readFileSync(archive);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Packs `files` of the plugin at `root` as `<name>/…` in a .tar.gz, as installing unpacks it. */
export async function packPlugin(root: string, name: string, files: readonly string[]): Promise<Buffer> {
  return packSnapshot(name, readSnapshot(root, files));
}

/**
 * Publishes the plugin at `root` (checked: `files` are what it is made of) to `<login>/<repository>`. Refuses a
 * version that is already released there, before changing anything.
 */
export async function publishPlugin(
  github: GitHubApi,
  root: string,
  manifest: Manifest,
  files: readonly string[],
  repository = manifest.name,
  wait?: (ms: number) => Promise<unknown>,
  categories?: readonly string[],
): Promise<PublishedPlugin> {
  if (!isValidRepositoryName(repository)) throw new EngineError("invalid_input", "A repository's name has letters, digits, '.', '-' and '_' (and cannot be '.' or '..')");
  if (!SEMVER_TAG.test(manifest.version)) throw new EngineError("invalid_input", `${MANIFEST} "version" (${manifest.version}) must be a semantic version, such as "0.1.0"`);
  const validatedCategories = categories !== undefined ? validatePluginCategories(categories) : undefined;
  const committed = readSnapshot(root, files, validatedCategories);
  const first = committed.find((file) => file.path === MANIFEST);
  if (!first) throw new EngineError("invalid_input", `${MANIFEST} must be a regular file at the top of the plugin folder`);
  const archive = await packSnapshot(manifest.name, committed);
  if (archive.length > MAX_ARCHIVE_BYTES) throw new EngineError("invalid_input", `The packed archive is larger than ${Math.round(MAX_ARCHIVE_BYTES / 1024 / 1024)} MB`);

  const login = String((await github.ok("GET", "/user")).login);
  const id = `${login.toLowerCase()}/${manifest.name}`;
  const tag = `v${manifest.version}`;
  const taken = () => new EngineError("conflict", `Your GitHub account already has a repository named ${repository} that isn't the plugin ${manifest.name}. Pick another (--repository), or rename it on GitHub.`);

  const repo = `/repos/${login}/${repository}`;
  let found = await github.request("GET", repo);
  const created = found.status === 404;
  if (created) {
    found = await github.request("POST", "/user/repos", { name: repository, description: wordsIn(manifest.description).slice(0, 350), private: false });
    if (found.status === 422 && alreadyExists(found.data)) throw taken();
  }
  const view = created ? github.check("POST", "/user/repos", found) : github.check("GET", repo, found);
  if (view.fork || view.private || String(view.full_name).toLowerCase() !== `${login}/${repository}`.toLowerCase()) throw taken();
  const branch = String(view.default_branch);
  const topics: string[] = Array.isArray(view.topics) ? view.topics : [];
  const ensureTopic = async () => {
    if (!topics.includes(TOPIC)) {
      await github.ok("PUT", `${repo}/topics`, { names: [...topics, TOPIC] });
      topics.push(TOPIC);
    }
  };
  const head = await github.request("GET", `${repo}/git/ref/heads/${branch}`);
  let parent: string | undefined;
  if (head.status === 200) {
    parent = String(head.data.object.sha);
    // The repository is this plugin's when its manifest at the top names it.
    const top = await github.request("GET", `${repo}/contents/${MANIFEST}?ref=${parent}`);
    if (top.status !== 404) github.check("GET", `${repo}/contents/${MANIFEST}`, top);
    if (manifestName(top.data?.content) !== manifest.name) throw taken();
  } else if (head.status !== 404 && head.status !== 409) github.check("GET", `${repo}/git/ref/heads/${branch}`, head);
  const asset = `${manifest.name}-${manifest.version}.tar.gz`;
  const finish = async (release: any): Promise<PublishedPlugin> => {
    await ensureTopic();
    const assets = (release.assets ?? []) as { id?: number; name?: string; state?: string }[];
    const uploaded = assets.some((each) => each.name === asset && each.state !== "starter");
    if (!uploaded) {
      for (const broken of assets) {
        if (broken.name === asset && broken.state === "starter" && broken.id !== undefined) {
          await github.ok("DELETE", `${repo}/releases/assets/${broken.id}`);
        }
      }
      const upload = `${String(release.upload_url).replace(/\{.*\}$/, "")}?name=${encodeURIComponent(asset)}`;
      await github.upload(upload, archive, "application/gzip");
    }
    const finalRelease = release.draft ? await github.ok("PATCH", `${repo}/releases/${release.id}`, { draft: false }) : release;
    return { id, repository: String(view.html_url), tag, release: String(finalRelease.html_url), asset };
  };
  // An empty repository has no tags; GitHub answers 409 there.
  const released = parent ? await github.request("GET", `${repo}/git/ref/tags/${encodeURIComponent(tag)}`) : { status: 404, data: undefined };
  if (released.status === 200) {
    // A publish stopped after making a published release (or mid-upload, leaving a GitHub "starter" asset) gets its archive now.
    const stopped = await github.request("GET", `${repo}/releases/tags/${encodeURIComponent(tag)}`);
    if (stopped.status === 200) {
      const assets = (stopped.data.assets ?? []) as { id?: number; name?: string; state?: string }[];
      const uploaded = assets.some((each) => each.name === asset && each.state !== "starter");
      if (!uploaded) return finish(stopped.data);
    }
    throw new EngineError("conflict", `${manifest.name} ${manifest.version} is already published (${view.html_url}/releases/tag/${tag}). Raise "version" in ${MANIFEST} to publish again.`);
  }
  if (released.status !== 404) github.check("GET", `${repo}/git/ref/tags/${tag}`, released);
  // What was published before and isn't now goes; hidden files (a workflow) and a license added on GitHub stay.
  const ours = (file: string) => !file.split("/").some((part) => part.startsWith(".")) && !/^(?:LICEN[CS]E|COPYING)(?:\.[^/]*)?$/i.test(file);
  // Resume an unfinished draft release for this tag: if its commit and tree already match `committed`, finish it
  // directly; otherwise commit fresh files, purge stale draft assets, retarget the draft to the new commit, and finish.
  let existingDraft: any;
  if (parent) {
    const listed = await github.request("GET", `${repo}/releases?per_page=100`);
    if (listed.status === 200 && Array.isArray(listed.data)) {
      const draft = listed.data.find((each: any) => each?.draft === true && each?.tag_name === tag);
      if (draft) {
        if (draft.target_commitish === parent && (await remoteTreeMatches(github, repo, parent, committed, ours))) {
          return finish(draft);
        }
        existingDraft = draft;
      }
    }
  }
  await ensureTopic();

  // The manifest goes first, so a publish stopped after it finds the repository the plugin's.
  const commit = await commitFiles(github, repo, branch, parent, committed, `${manifest.name} ${manifest.version}`, ours, first, wait);
  const releaseTitle = `${manifest.displayName ? wordsIn(manifest.displayName) : manifest.name} ${manifest.version}`;
  const releaseBody = wordsIn(manifest.description);
  if (existingDraft) {
    for (const stale of (existingDraft.assets ?? []) as { id?: number }[]) {
      if (stale.id !== undefined) await github.ok("DELETE", `${repo}/releases/assets/${stale.id}`);
    }
    const updated = await github.ok("PATCH", `${repo}/releases/${existingDraft.id}`, {
      target_commitish: commit,
      name: releaseTitle,
      body: releaseBody,
    });
    return finish(updated);
  }
  // Create as draft first so the plugin index never sees the release before its .tar.gz asset is uploaded.
  const release = await github.ok("POST", `${repo}/releases`, {
    tag_name: tag,
    target_commitish: commit,
    name: releaseTitle,
    body: releaseBody,
    draft: true,
  });
  return finish(release);
}

function gitBlobSha(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

async function remoteTreeMatches(
  github: GitHubApi,
  repo: string,
  commitSha: string,
  committed: readonly RepositoryFile[],
  ours: (file: string) => boolean,
): Promise<boolean> {
  const commit = await github.request("GET", `${repo}/git/commits/${encodeURIComponent(commitSha)}`);
  const treeSha = typeof commit.data?.tree?.sha === "string" ? commit.data.tree.sha : undefined;
  if (commit.status !== 200 || !treeSha) return false;
  const tree = await github.request("GET", `${repo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`);
  if (tree.status !== 200 || !Array.isArray(tree.data?.tree) || tree.data?.truncated) return false;
  const expected = new Map(committed.map((file) => [file.path, { sha: gitBlobSha(file.bytes), mode: file.mode }]));
  let matched = 0;
  for (const item of tree.data.tree as { path?: unknown; type?: unknown; sha?: unknown; mode?: unknown }[]) {
    if (item.type !== "blob" || typeof item.path !== "string") continue;
    if (!ours(item.path)) continue;
    const want = expected.get(item.path);
    if (!want || item.sha !== want.sha || item.mode !== want.mode) return false;
    matched++;
  }
  return matched === expected.size;
}

function manifestName(content: unknown): string | undefined {
  try {
    const name = (JSON.parse(Buffer.from(String(content), "base64").toString("utf8")) as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}
