// Putting files in a repository's branch through GitHub's REST API, no git: what `omg skill publish` and
// `omg plugin publish` share. An empty repository takes its first file through the contents API; the rest go in
// trees on the last commit, where what was published before and isn't now is taken out. Text goes in the trees
// themselves, a megabyte or so a request, and only other files as blobs: GitHub refuses a burst of hundreds of
// requests (its secondary rate limit), and a plugin's page can be hundreds of scripts.
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { EngineError } from "../core/errors.ts";
import type { GitHubApi } from "./account.ts";

/** About how much text one tree request carries. */
const TREE_TEXT = 1_000_000;

export interface RepositoryFile {
  path: string;
  bytes: Buffer;
  mode: "100644" | "100755";
}

export interface TreeBlob {
  path: string;
  mode: string;
  sha: string;
}

export interface CommitTree {
  treeSha: string;
  blobs: TreeBlob[];
}

async function settledRequest(
  github: GitHubApi,
  method: string,
  url: string,
  body: unknown,
  wait: (ms: number) => Promise<unknown>,
) {
  let sent = await github.request(method, url, body);
  for (let attempt = 0; sent.status === 409 && attempt < 15; attempt++) {
    await wait(2000);
    sent = await github.request(method, url, body);
  }
  return github.check(method, url, sent);
}

/** Reads the recursive blob tree for `commitSha` of `repo`, retrying briefly while a fresh repository settles. */
export async function readCommitTree(
  github: GitHubApi,
  repo: string,
  commitSha: string,
  wait = (ms: number) => new Promise((done) => setTimeout(done, ms)),
): Promise<CommitTree> {
  const treeSha = String((await settledRequest(github, "GET", `${repo}/git/commits/${commitSha}`, undefined, wait)).tree.sha);
  const data = await settledRequest(github, "GET", `${repo}/git/trees/${treeSha}?recursive=1`, undefined, wait);
  if (data.truncated) {
    throw new EngineError("failed", "The GitHub repository tree is too large for OhMyGame to reconcile safely.");
  }
  const raw = Array.isArray(data.tree) ? (data.tree as { path: string; type: string; mode: string; sha: string }[]) : [];
  return {
    treeSha,
    blobs: raw.filter((item) => item.type === "blob").map(({ path, mode, sha }) => ({ path, mode, sha })),
  };
}

/**
 * Commits `files` to `branch` of `repo` (`/repos/<owner>/<name>`) on `parent`, or as its first commit when the
 * repository is empty (no parent). `ours` says which files already there were published before, so go when they
 * aren't in `files` now; others (a license, a workflow added on GitHub) stay. Returns the commit.
 */
export async function commitFiles(
  github: GitHubApi,
  repo: string,
  branch: string,
  parent: string | undefined,
  files: readonly RepositoryFile[],
  message: string,
  ours: (file: string) => boolean,
  first: RepositoryFile = files[0]!,
  wait = (ms: number) => new Promise((done) => setTimeout(done, ms)),
  knownTree?: CommitTree,
): Promise<string> {
  // Only the contents API writes to an empty repository.
  const seeded = !parent;
  parent ??= String((await github.ok("PUT", `${repo}/contents/${first.path.split("/").map(encodeURIComponent).join("/")}`, { message, content: first.bytes.toString("base64") })).commit.sha);
  const post = async (url: string, body: unknown) => String((await settledRequest(github, "POST", url, body, wait)).sha);
  type Entry = { path: string; mode: string; type: "blob"; sha?: string | null; content?: string };
  const text = (bytes: Buffer) => !bytes.includes(0) && isUtf8(bytes);
  const tree: Entry[] = files.filter((file) => text(file.bytes)).map((file) => ({ path: file.path, mode: file.mode, type: "blob", content: file.bytes.toString("utf8") }));
  const others = files.filter((file) => !text(file.bytes));
  // Four at a time.
  for (let at = 0; at < others.length; at += 4)
    tree.push(...(await Promise.all(others.slice(at, at + 4).map(async (file) => ({ path: file.path, mode: file.mode, type: "blob" as const, sha: await post(`${repo}/git/blobs`, { content: file.bytes.toString("base64"), encoding: "base64" }) })))));
  const current = !seeded && knownTree ? knownTree : await readCommitTree(github, repo, parent, wait);
  let treeSha = current.treeSha;
  const held = new Set(files.map((file) => file.path));
  tree.push(...current.blobs.filter((item) => ours(item.path) && !held.has(item.path)).map((item) => ({ path: item.path, mode: item.mode, type: "blob" as const, sha: null })));
  // Each tree builds on the last.
  for (let at = 0; at < tree.length; ) {
    let size = 0;
    let end = at;
    while (end < tree.length && (end === at || size + (tree[end]!.content?.length ?? 0) <= TREE_TEXT)) size += tree[end++]!.content?.length ?? 0;
    treeSha = await post(`${repo}/git/trees`, { base_tree: treeSha, tree: tree.slice(at, end) });
    at = end;
  }
  const commit = String((await github.ok("POST", `${repo}/git/commits`, { message, tree: treeSha, parents: [parent] })).sha);
  await github.ok("PATCH", `${repo}/git/refs/heads/${branch}`, { sha: commit });
  return commit;
}

/** GitHub's answer to making something that is there already (either in `errors[]` or top-level `message`, e.g. `POST /git/refs`). */
export function alreadyExists(data: any): boolean {
  if (typeof data?.message === "string" && /already exists/i.test(data.message)) return true;
  return Array.isArray(data?.errors) && data.errors.some((error: any) => error?.code === "already_exists" || /already exists/i.test(String(error?.message)));
}

/** Git's id for a blob of these bytes. */
export function gitBlob(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * RE2-compatible GitHub repository name pattern: `[A-Za-z0-9._-]+`, excluding `.` and `..`.
 * Pair with `minLength: 1, maxLength: 100` in JSON Schema (or use `isValidRepositoryName`).
 */
export const REPOSITORY_NAME_PATTERN = "^(?:[A-Za-z0-9_-]|\\.[A-Za-z0-9_-]|\\.\\.[A-Za-z0-9._-])[A-Za-z0-9._-]*$";
const REPOSITORY_NAME_RE = new RegExp(REPOSITORY_NAME_PATTERN);

export const isValidRepositoryName = (name: string): boolean => name.length >= 1 && name.length <= 100 && REPOSITORY_NAME_RE.test(name);
