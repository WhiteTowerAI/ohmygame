// Putting files in a repository's branch through GitHub's REST API, no git: what `omg skill publish` and
// `omg plugin publish` share. An empty repository takes its first file through the contents API; the rest go as
// blobs in a tree on the last commit, where what was published before and isn't now is taken out.
import { createHash } from "node:crypto";
import type { GitHubApi } from "./account.ts";

export interface RepositoryFile {
  path: string;
  bytes: Buffer;
  mode: "100644" | "100755";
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
): Promise<string> {
  // Only the contents API writes to an empty repository.
  parent ??= String((await github.ok("PUT", `${repo}/contents/${first.path.split("/").map(encodeURIComponent).join("/")}`, { message, content: first.bytes.toString("base64") })).commit.sha);
  const tree: { path: string; mode: string; type: "blob"; sha: string | null }[] = [];
  // Four at a time.
  for (let at = 0; at < files.length; at += 4) {
    tree.push(
      ...(await Promise.all(
        files.slice(at, at + 4).map(async (file) => {
          // For a few seconds after an empty repository's first commit, GitHub still calls it empty.
          let sent = await github.request("POST", `${repo}/git/blobs`, { content: file.bytes.toString("base64"), encoding: "base64" });
          for (let attempt = 0; sent.status === 409 && attempt < 15; attempt++) {
            await wait(2000);
            sent = await github.request("POST", `${repo}/git/blobs`, { content: file.bytes.toString("base64"), encoding: "base64" });
          }
          return { path: file.path, mode: file.mode, type: "blob" as const, sha: String(github.check("POST", `${repo}/git/blobs`, sent).sha) };
        }),
      )),
    );
  }
  const base = String((await github.ok("GET", `${repo}/git/commits/${parent}`)).tree.sha);
  const listed = (await github.ok("GET", `${repo}/git/trees/${base}?recursive=1`)).tree as { path: string; type: string; mode: string }[];
  const held = new Set(files.map((file) => file.path));
  const gone = listed.filter((item) => item.type === "blob" && ours(item.path) && !held.has(item.path)).map((item) => ({ path: item.path, mode: item.mode, type: "blob" as const, sha: null }));
  const treeSha = String((await github.ok("POST", `${repo}/git/trees`, { base_tree: base, tree: [...tree, ...gone] })).sha);
  const commit = String((await github.ok("POST", `${repo}/git/commits`, { message, tree: treeSha, parents: [parent] })).sha);
  await github.ok("PATCH", `${repo}/git/refs/heads/${branch}`, { sha: commit });
  return commit;
}

/** GitHub's answer to making something that is there already. */
export function alreadyExists(data: any): boolean {
  return Array.isArray(data?.errors) && data.errors.some((error: any) => error?.code === "already_exists" || /already exists/.test(String(error?.message)));
}

/** Git's id for a blob of these bytes. */
export function gitBlob(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
