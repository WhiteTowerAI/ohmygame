// A plugin's archive: downloading a GitHub release, unpacking a .tar.gz as installing does, and one hash for an
// installed plugin's files.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { extractTarGz } from "../core/process.ts";
import { isOsMetadata, relativePath } from "../core/relative.ts";
import { fetchWithRetry, readResponseBytes, readResponseText, ResponseTooLargeError } from "../core/network.ts";
import { MANIFEST } from "./manifest.ts";

const MAX_DOWNLOAD = 50 * 1024 * 1024;
const MAX_RELEASE_META_BYTES = 5 * 1024 * 1024;
const MAX_UNPACKED = 250 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10_000;
const GITHUB_SHORT = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)(?:@(.+))?$/;
export const SEMVER_TAG = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface GitHubRef {
  owner: string;
  repo: string;
  tag?: string;
}

/**
 * Parses `owner/repo[@tag]`, `github:owner/repo[@tag]`, or `https://github.com/owner/repo[.git][/releases/tag/<tag>]`.
 */
export function parseGitHubSource(raw: string): GitHubRef | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("market:")) return undefined;
  const fromUrl = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)(?:\/([^?#]*))?/i.exec(trimmed);
  if (fromUrl) {
    const owner = fromUrl[1]!;
    const repo = fromUrl[2]!.replace(/\.git$/i, "");
    const tail = (fromUrl[3] ?? "").replace(/\/+$/, "");
    let tag: string | undefined;
    if (tail) {
      const tagMatch = /^releases\/tag\/([^/]+)$/i.exec(tail);
      if (tagMatch) {
        try {
          tag = decodeURIComponent(tagMatch[1]!);
        } catch {
          return undefined;
        }
      } else if (!/^releases(?:\/latest)?$/i.test(tail)) {
        return undefined;
      }
    }
    if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(repo)) return undefined;
    return { owner, repo, ...(tag ? { tag } : {}) };
  }
  const match = GITHUB_SHORT.exec(trimmed.replace(/^github:/i, ""));
  if (!match) return undefined;
  const owner = match[1]!;
  const repo = match[2]!.replace(/\.git$/i, "");
  const tag = match[3]?.trim() || undefined;
  if (!/^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(repo)) return undefined;
  return { owner, repo, ...(tag ? { tag } : {}) };
}

/** Extracts a semver string from a GitHub release tag such as `v0.2.0` or `0.2.0`; undefined for non-semver tags. */
export function parseReleaseVersion(tag: string | undefined): string | undefined {
  const clean = tag?.trim().replace(/^v(?=\d)/i, "");
  return clean && SEMVER_TAG.test(clean) ? clean : undefined;
}

export type ReleaseMeta =
  | { status: 304 }
  | { status: 200; etag?: string; tag?: string; version?: string; url?: string };

/** Reads a GitHub release's metadata with optional ETag conditional request and optional OAuth token. */
export async function fetchReleaseMeta(
  owner: string,
  repo: string,
  options?: { tag?: string; etag?: string; token?: string },
): Promise<ReleaseMeta> {
  const api = process.env.OMG_GITHUB_API || "https://api.github.com";
  const endpoint = `${api}/repos/${owner}/${repo}/releases/${options?.tag ? `tags/${encodeURIComponent(options.tag)}` : "latest"}`;
  const request = (withToken: boolean) =>
    fetchWithRetry(
      endpoint,
      {
        headers: {
          accept: "application/vnd.github+json",
          ...(options?.etag ? { "if-none-match": options.etag } : {}),
          ...(withToken && options?.token ? { authorization: `Bearer ${options.token}` } : {}),
        },
      },
      { timeoutMs: 30_000 },
    );
  let release = await request(Boolean(options?.token));
  // A revoked publish token must not block reading public releases.
  if (release.status === 401 && options?.token) {
    await release.body?.cancel().catch(() => {});
    release = await request(false);
  }
  if (release.status === 304) {
    await release.body?.cancel().catch(() => {});
    return { status: 304 };
  }
  if (release.status === 404) {
    await release.body?.cancel().catch(() => {});
    throw new EngineError("not_found", `${owner}/${repo} has no release${options?.tag ? ` ${options.tag}` : ""} on GitHub`);
  }
  if (!release.ok) {
    await release.body?.cancel().catch(() => {});
    throw new EngineError("unavailable", `GitHub answered ${release.status} for ${owner}/${repo}`, { retryable: release.status === 429 || release.status >= 500 });
  }
  let body: { tag_name?: string; tarball_url?: string; assets?: { name: string; browser_download_url: string }[] };
  try {
    body = JSON.parse(await readResponseText(release, MAX_RELEASE_META_BYTES, endpoint)) as typeof body;
  } catch (cause) {
    if (cause instanceof ResponseTooLargeError) throw new EngineError("invalid_input", cause.message);
    throw cause;
  }
  const asset = body.assets?.find((item) => /\.(tar\.gz|tgz)$/.test(item.name));
  const url = asset?.browser_download_url ?? body.tarball_url;
  const tag = typeof body.tag_name === "string" ? body.tag_name : undefined;
  const version = parseReleaseVersion(tag);
  const etag = release.headers.get("etag") ?? undefined;
  return { status: 200, ...(etag ? { etag } : {}), ...(tag ? { tag } : {}), ...(version ? { version } : {}), ...(url ? { url } : {}) };
}

/** Downloads a GitHub release: its first .tar.gz asset if it has one, else the source tarball. */
export async function download(owner: string, repo: string, tag: string | undefined, dir: string, options?: { token?: string; url?: string }): Promise<string> {
  let url = options?.url;
  if (!url) {
    const meta = await fetchReleaseMeta(owner, repo, { ...(tag ? { tag } : {}), ...(options?.token ? { token: options.token } : {}) });
    if (meta.status === 200) url = meta.url;
  }
  if (!url) throw new EngineError("not_found", `${owner}/${repo}'s release has nothing to download`);
  const response = await fetchWithRetry(url, undefined, { timeoutMs: 120_000 });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new EngineError("unavailable", `Downloading ${url} failed: ${response.status}`, { retryable: response.status === 429 || response.status >= 500 });
  }
  let raw: Uint8Array;
  try {
    raw = await readResponseBytes(response, MAX_DOWNLOAD, "The plugin's archive");
  } catch (cause) {
    if (cause instanceof ResponseTooLargeError) throw new EngineError("invalid_input", "The plugin's archive is larger than 50 MB");
    throw cause;
  }
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  return unpack(bytes, dir, `${owner}/${repo}`);
}

async function stripOsMetadata(dir: string): Promise<void> {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (isOsMetadata(item.name)) await rm(full, { recursive: true, force: true });
    else if (item.isDirectory()) await stripOsMetadata(full);
  }
}

/** A plugin's .tar.gz unpacked in `dir`: the folder with its manifest, at the top or in the one folder there. */
export async function unpack(bytes: Buffer, dir: string, label: string): Promise<string> {
  const archive = path.join(dir, "plugin.tar.gz");
  await writeFile(archive, bytes);
  const out = path.join(dir, "extracted");
  await mkdir(out);
  await extractTarGz(archive, out, { label: "The plugin's archive", maxEntries: MAX_ARCHIVE_ENTRIES, maxBytes: MAX_UNPACKED });
  let root: string | undefined;
  if (existsSync(path.join(out, MANIFEST))) root = out;
  else {
    const top = (await readdir(out, { withFileTypes: true })).filter((entry) => !isOsMetadata(entry.name));
    const only = top.length === 1 && top[0]!.isDirectory() ? path.join(out, top[0]!.name) : undefined;
    if (only && existsSync(path.join(only, MANIFEST))) root = only;
  }
  if (!root) throw new EngineError("invalid_input", `${label}'s release has no ${MANIFEST} at its top`);
  await stripOsMetadata(root);
  return root;
}

/** One hash for a folder's files and their names, so an install can be checked later. */
export async function hashFolder(root: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (dir: string): Promise<{ rel: string; full: string; kind: "file" | "link" }[]> => {
    const items = await readdir(dir, { withFileTypes: true });
    const files: { rel: string; full: string; kind: "file" | "link" }[] = [];
    for (const item of items) {
      if (isOsMetadata(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) files.push(...(await walk(full)));
      else if (item.isFile()) files.push({ rel: relativePath(root, full), full, kind: "file" });
      else if (item.isSymbolicLink()) files.push({ rel: relativePath(root, full), full, kind: "link" });
    }
    return files;
  };
  for (const file of (await walk(root)).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    if (file.kind === "link") {
      hash.update("L\0");
      hash.update(file.rel);
      hash.update("\0");
      hash.update(await readlink(file.full));
      hash.update("\0");
    } else {
      hash.update(file.rel);
      hash.update("\0");
      hash.update(await readFile(file.full));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}
