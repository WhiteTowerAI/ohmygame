// A plugin's archive: downloading a GitHub release, unpacking a .tar.gz as installing does, and one hash for an
// installed plugin's files.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { TAR, tarFailure, tarPath } from "../core/process.ts";
import { netFetch } from "../core/network.ts";
import { MANIFEST } from "./manifest.ts";

const MAX_DOWNLOAD = 50 * 1024 * 1024;

/** Downloads a GitHub release: its first .tar.gz asset if it has one, else the source tarball. */
export async function download(owner: string, repo: string, tag: string | undefined, dir: string): Promise<string> {
  const api = process.env.OMG_GITHUB_API || "https://api.github.com";
  const release = await netFetch(`${api}/repos/${owner}/${repo}/releases/${tag ? `tags/${encodeURIComponent(tag)}` : "latest"}`, { headers: { accept: "application/vnd.github+json" } });
  if (release.status === 404) throw new EngineError("not_found", `${owner}/${repo} has no release${tag ? ` ${tag}` : ""} on GitHub`);
  if (!release.ok) throw new EngineError("unavailable", `GitHub answered ${release.status} for ${owner}/${repo}`, { retryable: true });
  const body = (await release.json()) as { tarball_url?: string; assets?: { name: string; browser_download_url: string }[] };
  const asset = body.assets?.find((item) => /\.(tar\.gz|tgz)$/.test(item.name));
  const url = asset?.browser_download_url ?? body.tarball_url;
  if (!url) throw new EngineError("not_found", `${owner}/${repo}'s release has nothing to download`);
  const response = await netFetch(url);
  if (!response.ok) throw new EngineError("unavailable", `Downloading ${url} failed: ${response.status}`, { retryable: true });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD) throw new EngineError("invalid_input", "The plugin's archive is larger than 50 MB");
  return unpack(bytes, dir, `${owner}/${repo}`);
}

/** A plugin's .tar.gz unpacked in `dir`: the folder with its manifest, at the top or in the one folder there. */
export async function unpack(bytes: Buffer, dir: string, label: string): Promise<string> {
  const archive = path.join(dir, "plugin.tar.gz");
  await writeFile(archive, bytes);
  const out = path.join(dir, "extracted");
  await mkdir(out);
  const result = spawnSync(TAR, ["-xzf", tarPath(out, archive)], { cwd: out, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new EngineError("invalid_input", `The plugin's archive didn't unpack: ${tarFailure(result)}`);
  if (existsSync(path.join(out, MANIFEST))) return out;
  const top = await readdir(out, { withFileTypes: true });
  const only = top.length === 1 && top[0]!.isDirectory() ? path.join(out, top[0]!.name) : undefined;
  if (only && existsSync(path.join(only, MANIFEST))) return only;
  throw new EngineError("invalid_input", `${label}'s release has no ${MANIFEST} at its top`);
}

/** One hash for a folder's files and their names, so an install can be checked later. */
export async function hashFolder(root: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (dir: string): Promise<string[]> => {
    const items = await readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) files.push(...(await walk(full)));
      else if (item.isFile()) files.push(full);
    }
    return files;
  };
  for (const file of (await walk(root)).sort()) {
    hash.update(path.relative(root, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}
