// `bun run release <package|collect|prune-r2> --tag vX.Y.Z …`: the steps .github/workflows/release.yml runs when a
// tag is pushed or published, kept here so the same thing can be tried on one computer.
//
//   release package --tag v0.2.0 [--out dir]
//       Checks that the tag names this version across engine, CLI and desktop, then packages this platform with
//       `bun run package` into --out (DMG + update archive on macOS, tarball elsewhere).
//   release collect <folder> --tag v0.2.0 [--platforms darwin-arm64,linux-x64] [--mac-update-base https://...]
//       <folder> holds the platform artifacts. Checks each archive against its SHA-256 and version, builds
//       macos-update.json (with optional versioned mirror URL and minisign signature) and release-notes.json,
//       adds install.sh / install.ps1, and writes SHA256SUMS.
//   release prune-r2 --tag v0.2.0 [--keep 3]
//       Removes older `<prefix>/omg/v*` folders on R2 while keeping `latest/`, the newest `--keep` versions, this
//       tag, and whatever version `latest/` currently points to.
//
// Signing is the package's (scripts/sign.ts, when the team's Developer ID is given). The workflow makes a draft
// Release; the maintainer publishes it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compareVersion } from "../packages/protocol/src/index.ts";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { serializeReleaseNotesBundle, type ReleaseNotesBundle } from "../packages/engine/src/update/changelog-format.ts";
import { buildRepoReleaseNotes, renderVersionBody } from "./release-notes.ts";
import { setupName } from "./setup.ts";

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
const DEFAULT_R2_KEEP = 3;
const RELEASE_TAG = /^v[0-9][A-Za-z0-9._-]*$/;
const repo = path.resolve(import.meta.dirname, "..");

function fail(message: string): never {
  process.stderr.write(`release: ${message}\n`);
  process.exit(1);
}

/** The version a tag names, if it matches engine, CLI, and desktop shell versions. */
function versionOf(tag: string | undefined): string {
  if (!tag) fail("--tag is needed, like --tag v0.2.0.");
  const version = tag.replace(/^v/, "");
  const cli = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(repo, "crates/omg/Cargo.toml"), "utf8"))?.[1];
  const desktop = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(repo, "apps/desktop/Cargo.toml"), "utf8"))?.[1];
  const config = JSON.parse(readFileSync(path.join(repo, "apps/desktop/tauri.conf.json"), "utf8")) as { version: string };
  if (version !== ENGINE_VERSION || version !== cli || version !== desktop || version !== config.version) {
    fail(`the tag ${tag} doesn't match this checkout: engine ${ENGINE_VERSION}, CLI ${cli}, desktop Cargo ${desktop}, Tauri ${config.version}.`);
  }
  return version;
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function collect(folder: string, version: string, platforms: string[], macUpdateBase: string | undefined, githubBodyFile: string | undefined) {
  if (macUpdateBase !== undefined && !macUpdateBase.startsWith("https://")) {
    fail("--mac-update-base must be an HTTPS URL.");
  }
  let notesBundle: ReleaseNotesBundle;
  try {
    notesBundle = buildRepoReleaseNotes(version, { strict: true });
    if (githubBodyFile) writeFileSync(path.resolve(githubBodyFile), renderVersionBody(notesBundle, version));
  } catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
  }
  const mac: Record<string, { file: string; sha256: string; url?: string; signature?: string }> = {};
  const sums: string[] = [];
  for (const platform of platforms) {
    if (!PLATFORMS.includes(platform)) fail(`Unknown platform ${platform}.`);
    if (platform.startsWith("darwin-")) {
      const arch = platform.endsWith("-arm64") ? "arm64" : "x64";
      const base = `OhMyGame-${version}-${arch}`;
      const dmg = `${base}.dmg`;
      const archive = `${base}.app.tar.gz`;
      const versionFile = `omg-${platform}.version`;
      const missing = [dmg, archive, `${archive}.sha256`, versionFile].filter((file) => !existsSync(path.join(folder, file)));
      if (missing.length) fail(`${platform} has no ${missing.join(", ")} in ${folder}.`);
      const archiveHash = sha256(path.join(folder, archive));
      if (readFileSync(path.join(folder, `${archive}.sha256`), "utf8").split(/\s+/)[0] !== archiveHash) {
        fail(`${archive} doesn't match its .sha256.`);
      }
      const built = readFileSync(path.join(folder, versionFile), "utf8").trim();
      if (built !== version) fail(`${archive} is version ${built}, not ${version}.`);
      const sigFile = `${archive}.sig`;
      const signature = existsSync(path.join(folder, sigFile)) ? readFileSync(path.join(folder, sigFile), "utf8").trim() : undefined;
      if (existsSync(path.join(folder, sigFile)) && !signature) fail(`${sigFile} is empty.`);
      mac[arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64"] = {
        file: archive,
        sha256: archiveHash,
        ...(macUpdateBase ? { url: `${macUpdateBase.replace(/\/+$/, "")}/${archive}` } : {}),
        ...(signature ? { signature } : {}),
      };
      sums.push(`${sha256(path.join(folder, dmg))}  ${dmg}`);
      sums.push(`${archiveHash}  ${archive}`);
      if (signature) sums.push(`${sha256(path.join(folder, sigFile))}  ${sigFile}`);
      continue;
    }
    const archive = `omg-${platform}.tar.gz`;
    const missing = [archive, `${archive}.sha256`, `omg-${platform}.version`].filter((file) => !existsSync(path.join(folder, file)));
    if (missing.length) fail(`${platform} has no ${missing.join(", ")} in ${folder}.`);
    const hash = sha256(path.join(folder, archive));
    if (readFileSync(path.join(folder, `${archive}.sha256`), "utf8").split(/\s+/)[0] !== hash) fail(`${archive} doesn't match its .sha256.`);
    const built = readFileSync(path.join(folder, `omg-${platform}.version`), "utf8").trim();
    if (built !== version) fail(`${archive} is version ${built}, not ${version}.`);
    sums.push(`${hash}  ${archive}`);
  }
  if (platforms.includes("win32-x64")) {
    const setup = setupName(version);
    const missing = [setup, `${setup}.sha256`].filter((file) => !existsSync(path.join(folder, file)));
    if (missing.length) fail(`win32-x64 has no ${missing.join(", ")} in ${folder}.`);
    const hash = sha256(path.join(folder, setup));
    if (readFileSync(path.join(folder, `${setup}.sha256`), "utf8").split(/\s+/)[0] !== hash) fail(`${setup} doesn't match its .sha256.`);
    sums.push(`${hash}  ${setup}`);
  }
  for (const installer of ["install.sh", "install.ps1"]) {
    copyFileSync(path.join(repo, installer), path.join(folder, installer));
    sums.push(`${sha256(path.join(folder, installer))}  ${installer}`);
  }
  const notesFile = "release-notes.json";
  writeFileSync(path.join(folder, notesFile), serializeReleaseNotesBundle(notesBundle));
  sums.push(`${sha256(path.join(folder, notesFile))}  ${notesFile}`);
  if (Object.keys(mac).length) {
    const signed = Object.values(mac).filter((entry) => entry.signature).length;
    if (signed > 0 && signed < Object.keys(mac).length) {
      fail("some macOS archives are signed and others are missing a .sig file.");
    }
    const manifest = "macos-update.json";
    writeFileSync(path.join(folder, manifest), `${JSON.stringify({ version, platforms: mac }, null, 2)}\n`);
    sums.push(`${sha256(path.join(folder, manifest))}  ${manifest}`);
  }
  writeFileSync(path.join(folder, "SHA256SUMS"), `${sums.join("\n")}\n`);
  const extra = platforms.includes("win32-x64") ? `, ${setupName(version)}` : "";
  process.stdout.write(`${folder}: ${platforms.length} package${platforms.length === 1 ? "" : "s"} of ${version}${extra}, install.sh, install.ps1 and SHA256SUMS\n`);
}

export interface R2ObjectSummary {
  Key?: string;
  LastModified?: string;
}

/** Normalizes a version or tag string (`0.0.0-beta.6` or `v0.0.0-beta.6`) to a validated `v…` tag, or undefined. */
export function normalizeReleaseTag(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const tag = trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
  return RELEASE_TAG.test(tag) ? tag : undefined;
}

/** Extracts all `omg/v…` release tags referenced by a `macos-update.json` manifest (version + platform URLs). */
export function tagsFromMacUpdateManifest(rawJson: string): string[] {
  const parsed = JSON.parse(rawJson) as { version?: unknown; platforms?: Record<string, { url?: unknown }> };
  const tags = new Set<string>();
  if (typeof parsed.version === "string") {
    const tag = normalizeReleaseTag(parsed.version);
    if (tag) tags.add(tag);
  }
  if (parsed.platforms && typeof parsed.platforms === "object") {
    for (const entry of Object.values(parsed.platforms)) {
      if (typeof entry?.url !== "string") continue;
      const match = /\/omg\/(v[0-9][A-Za-z0-9._-]*)\//.exec(entry.url);
      if (match?.[1]) tags.add(match[1]);
    }
  }
  return [...tags];
}

/**
 * Selects older `<prefix>v…/` release directories to prune on R2.
 * Always protects `currentTag` and every tag in `protectedTags`, keeps at least `keep` newest folders overall,
 * and never touches `latest/` or keys outside `prefix` (such as legacy `beta.5.15` files at the parent prefix).
 */
export function staleR2Releases(
  objects: readonly R2ObjectSummary[],
  options: { prefix: string; currentTag?: string; protectedTags?: readonly string[]; keep?: number },
): string[] {
  const { prefix, keep = DEFAULT_R2_KEEP } = options;
  if (!prefix || prefix.startsWith("/") || prefix.includes("..") || !prefix.endsWith("/omg/")) {
    throw new Error(`Invalid R2 omg prefix: "${prefix}".`);
  }
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`Invalid keep count: ${String(keep)}.`);
  }
  const latestByFolder = new Map<string, number>();
  for (const obj of objects) {
    if (typeof obj.Key !== "string" || !obj.Key.startsWith(prefix)) continue;
    const rest = obj.Key.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) continue;
    const folder = rest.slice(0, slash);
    if (!RELEASE_TAG.test(folder)) continue;
    const modified = typeof obj.LastModified === "string" ? Date.parse(obj.LastModified) : Number.NaN;
    if (!Number.isFinite(modified)) {
      throw new Error(`R2 object "${obj.Key}" is missing a valid LastModified timestamp.`);
    }
    const previous = latestByFolder.get(folder);
    if (previous === undefined || modified > previous) latestByFolder.set(folder, modified);
  }
  const sorted = [...latestByFolder.entries()]
    .sort(([aTag, aTime], [bTag, bTime]) => bTime - aTime || compareVersion(bTag.slice(1), aTag.slice(1)) || bTag.localeCompare(aTag))
    .map(([folder]) => folder);

  const protectedSet = new Set<string>();
  const current = normalizeReleaseTag(options.currentTag);
  if (current) protectedSet.add(current);
  for (const raw of options.protectedTags ?? []) {
    const tag = normalizeReleaseTag(raw);
    if (tag) protectedSet.add(tag);
  }

  const kept = new Set<string>(sorted.slice(0, keep));
  for (const folder of sorted) {
    if (protectedSet.has(folder)) kept.add(folder);
  }
  return sorted.filter((folder) => !kept.has(folder));
}

function runAws(args: string[]): string {
  const result = spawnSync("aws", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || `exit ${result.status ?? result.signal}`).trim();
    throw new Error(`aws ${args.slice(0, 2).join(" ")} failed: ${detail}`);
  }
  return result.stdout;
}

function pruneR2(rawTag: string | undefined, keepRaw: string | undefined) {
  const currentTag = normalizeReleaseTag(rawTag);
  if (!currentTag) fail("--tag must be a valid release tag, like --tag v0.2.0.");
  const keep = keepRaw !== undefined ? Number(keepRaw) : DEFAULT_R2_KEEP;
  if (!Number.isInteger(keep) || keep < 1) fail("--keep must be a positive integer.");

  const accountId = process.env.R2_ACCOUNT_ID?.trim() ?? "";
  const bucket = process.env.R2_BUCKET?.trim() ?? "";
  const rawPrefix = (process.env.R2_DESKTOP_UPDATE_PREFIX?.trim() ?? "").replace(/\/+$/, "");
  if (!/^[a-zA-Z0-9_-]+$/.test(accountId)) fail("R2_ACCOUNT_ID is missing or invalid.");
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(bucket)) fail("R2_BUCKET is missing or invalid.");
  if (!rawPrefix || rawPrefix.startsWith("/") || rawPrefix.includes("..")) fail("R2_DESKTOP_UPDATE_PREFIX is missing or invalid.");

  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const omgPrefix = `${rawPrefix}/omg/`;
  const listed = JSON.parse(
    runAws(["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", omgPrefix, "--endpoint-url", endpoint, "--output", "json"]),
  ) as { Contents?: R2ObjectSummary[]; IsTruncated?: boolean };
  if (listed.IsTruncated) fail("R2 listing was truncated; refusing to prune on partial object list.");

  const objects = listed.Contents ?? [];
  const existingKeys = new Set(objects.flatMap((obj) => (typeof obj.Key === "string" ? [obj.Key] : [])));
  const protectedTags = new Set<string>([currentTag]);

  // Read live pointers directly from R2 (not the public CDN) so transient errors fail loudly instead of unprotecting `latest/`.
  const readR2Object = (key: string): string => runAws(["s3", "cp", `s3://${bucket}/${key}`, "-", "--endpoint-url", endpoint]);
  const latestVersionKeys = [...existingKeys].filter((key) => key.startsWith(`${omgPrefix}latest/`) && key.endsWith(".version")).sort();
  for (const key of latestVersionKeys) {
    const tag = normalizeReleaseTag(readR2Object(key));
    if (!tag) fail(`Live pointer ${key} did not contain a valid release version.`);
    protectedTags.add(tag);
  }
  const macManifestKey = `${omgPrefix}latest/macos-update.json`;
  if (existingKeys.has(macManifestKey)) {
    const manifestTags = tagsFromMacUpdateManifest(readR2Object(macManifestKey));
    if (!manifestTags.length) fail(`Live manifest ${macManifestKey} did not name a valid release version.`);
    for (const tag of manifestTags) protectedTags.add(tag);
  }

  const stale = staleR2Releases(objects, { prefix: omgPrefix, currentTag, protectedTags: [...protectedTags], keep });
  for (const oldTag of stale) {
    if (!RELEASE_TAG.test(oldTag)) continue;
    runAws(["s3", "rm", `s3://${bucket}/${omgPrefix}${oldTag}/`, "--recursive", "--endpoint-url", endpoint, "--only-show-errors"]);
    process.stdout.write(`Removed ${omgPrefix}${oldTag}/\n`);
  }
  if (!stale.length) process.stdout.write(`No old releases to prune under ${omgPrefix}\n`);
}

const entryUrl = (() => {
  try {
    return process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
  } catch {
    return "";
  }
})();

if (import.meta.url === entryUrl) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tag: { type: "string" },
      out: { type: "string" },
      platforms: { type: "string" },
      "mac-update-base": { type: "string" },
      "github-body": { type: "string" },
      keep: { type: "string" },
    },
  });
  const [command, folder] = positionals;
  if (command === "package") {
    const version = versionOf(values.tag);
    try {
      buildRepoReleaseNotes(version, { strict: true });
    } catch (cause) {
      fail(cause instanceof Error ? cause.message : String(cause));
    }
    const out = values.out ?? path.join(repo, "dist");
    const args = ["scripts/package.ts", "--version", version, ...(values.out ? ["--out", values.out] : []), ...(process.platform === "win32" ? ["--desktop"] : [])];
    const result = spawnSync(process.execPath, args, { cwd: repo, stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
    if (process.platform === "win32") {
      const setup = spawnSync(process.execPath, ["scripts/setup.ts", "--package", path.join(out, "omg-win32-x64"), "--out", out, "--version", version], { cwd: repo, stdio: "inherit" });
      process.exit(setup.status ?? 1);
    }
    process.exit(0);
  } else if (command === "collect" && folder) {
    collect(path.resolve(folder), versionOf(values.tag), values.platforms ? values.platforms.split(",") : PLATFORMS, values["mac-update-base"], values["github-body"]);
  } else if (command === "prune-r2") {
    try {
      pruneR2(values.tag, values.keep);
    } catch (cause) {
      fail(cause instanceof Error ? cause.message : String(cause));
    }
  } else {
    fail("use `release package --tag vX.Y.Z [--out dir]`, `release collect <folder> --tag vX.Y.Z [--platforms a,b]`, or `release prune-r2 --tag vX.Y.Z`.");
  }
}
