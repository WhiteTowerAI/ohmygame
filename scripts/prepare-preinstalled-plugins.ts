import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPluginArchive } from "../src/daemon/publish/archive.js";
import { indexPluginPackage } from "../src/daemon/plugin-index.js";
import { restoreTemplateGitignores } from "../src/daemon/plugin-pack.js";
import { packageSkills, type SkillsSource } from "../src/daemon/plugin-conversion.js";
import { isAppWidePlugin } from "../src/shared/plugin-manifest.js";
import type { PluginCategory } from "../src/shared/plugin-manifest.js";
import { isPreparedPluginIndex, type PreparedPluginIndex } from "../src/shared/preinstalled-plugins.js";
import { isLockedNpmPlugin, prepareNpmPlugin, unpackPinnedNpmPlugin, type LockedNpmPlugin } from "./preinstalled-npm.js";
import { MARKET_RELEASE_KEYS, readCatalog, unpackRelease, verifyReleaseSignature, type PluginRelease } from "../src/daemon/plugin-releases.js";
import { isOfficialRepository, PLUGIN_ARCHIVE_MAX_BYTES } from "../src/shared/plugins.js";
import { DOUBAO_MIGRATION_PACKAGES } from "../src/daemon/doubao-migration-package.js";
import { ELEVENLABS_MIGRATION_PACKAGES } from "../src/daemon/elevenlabs-migration-package.js";
import { SEEDANCE_MIGRATION_PACKAGES } from "../src/daemon/seedance-migration-package.js";
import { MODEL3D_MIGRATION_PACKAGES } from "../src/daemon/model3d-migration-package.js";
import { MINIMAX_MIGRATION_PACKAGES } from "../src/daemon/minimax-migration-package.js";
import { downloadWithRetry, git, replaceDirectory } from "./runtime-directory.js";
import { isPreinstalledSkillsLock, preinstalledSkillFile } from "../src/daemon/preinstalled-skills.js";
import { SKILL_RELEASE_KEYS, verifySkillRelease } from "../src/daemon/skill-market.js";

interface LockedSkillsPlugin {
  type?: "skills";
  pluginId: string;
  releaseId: string;
  repository: string;
  commit: string;
  release?: string;
  version: string;
  artifactSha256: string;
  /** The plugin's name, after `ohmygame/`. */
  name: string;
  /** Where its Skills are in the repository. */
  skills: string | string[];
  assets?: string;
  interface: NonNullable<SkillsSource["interface"]> & { shortDescription: string };
  categories?: PluginCategory[];
}

/**
 * One of OhMyGame's GitHub releases, as the market's v2 index lists it:
 * copied from that index's entry, signed with the market's key.
 */
interface LockedReleasePlugin {
  type: "release";
  pluginId: string;
  releaseId: string;
  /** `WhiteTowerAI/<repo>`. */
  repository: string;
  tag: string;
  commit: string;
  /** The archive on GitHub, when the release attaches it. */
  github?: string;
  release: PluginRelease;
}

interface LockFile {
  version: 1;
  plugins: (LockedSkillsPlugin | LockedNpmPlugin | LockedReleasePlugin)[];
}

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const lock = JSON.parse(await readFile(path.join(repositoryRoot, "config", "preinstalled-plugins.json"), "utf8")) as LockFile;
if (lock.version !== 1 || !Array.isArray(lock.plugins)) throw new Error("Invalid preinstalled Plugin lock file");

const output = path.join(repositoryRoot, ".runtime", "preinstalled-plugins");
const lockHash = createHash("sha256").update(JSON.stringify(lock));
for (const entry of lock.plugins) {
  if ("assets" in entry && entry.assets) lockHash.update(await createPluginArchive(path.resolve(repositoryRoot, entry.assets)));
}
const lockSha256 = lockHash.digest("hex");

if (await isCurrentOutput(output, lockSha256)) {
  console.log(`Reusing ${lock.plugins.length} prepared preinstalled Plugin${lock.plugins.length === 1 ? "" : "s"}`);
} else {
  await preparePlugins(output, lockSha256);
}

// The preinstalled Skills, under `skills/` in the same folder, which ships with the app.
await prepareSkills(path.join(output, "skills"));

// Disposable test and panel-regression inputs, never shipped as a second copy.
// Re-extract even on cache hits so local edits cannot alter the test baseline.
const sources = await mkdtemp(path.join(path.dirname(output), "preinstalled-sources-"));
try {
  const packages = path.join(sources, "packages");
  await mkdir(packages);
  for (const entry of lock.plugins) {
    if (entry.type === "release") {
      const directory = await mkdtemp(path.join(sources, "extract-"));
      await mkdir(path.join(directory, "package"));
      const root = await unpackRelease(entry.release, path.join(directory, "release.zip"), path.join(directory, "package"), (file) => cp(path.join(output, `${entry.releaseId}.zip`), file));
      // As installing it does.
      await restoreTemplateGitignores(root);
      await rename(root, path.join(packages, entry.release.id.split("/")[1]!));
      continue;
    }
    if (entry.type !== "npm") continue;
    if (!isLockedNpmPlugin(entry)) throw new Error("Invalid pinned npm plugin");
    const directory = await mkdtemp(path.join(sources, "extract-"));
    const root = await unpackPinnedNpmPlugin(entry, path.join(output, `${entry.releaseId}.tgz`), directory);
    await rename(root, path.join(packages, entry.package.split("/")[1]!));
  }
  await replaceDirectory(packages, path.join(repositoryRoot, ".runtime", "preinstalled-plugin-sources"));
} finally {
  await rm(sources, { recursive: true, force: true });
}

async function preparePlugins(destination: string, expectedLockSha256: string): Promise<void> {
  const runtimeDirectory = path.dirname(destination);
  await mkdir(runtimeDirectory, { recursive: true });
  const temporary = await mkdtemp(path.join(runtimeDirectory, "preinstalled-plugins-build-"));
  const prepared = path.join(temporary, "output");
  await mkdir(prepared);
  try {
    const plugins: PreparedPluginIndex["plugins"] = [];
    for (const entry of lock.plugins) {
      if (entry.type === "release") {
        const archive = await prepareRelease(entry, await mkdtemp(path.join(temporary, "release-")));
        const artifactFile = `${entry.releaseId}.zip`;
        await writeFile(path.join(prepared, artifactFile), archive);
        plugins.push({
          pluginId: entry.pluginId, releaseId: entry.releaseId, id: entry.release.id, version: entry.release.version,
          artifactFile, artifactSha256: entry.release.sha256, artifactBytes: entry.release.size,
          origin: { type: "github", repository: entry.repository, commit: entry.commit, release: entry.tag },
          signed: true,
        });
        continue;
      }
      if (entry.type === "npm") {
        if (!isLockedNpmPlugin(entry)) throw new Error("Invalid pinned npm plugin");
        const folder = await mkdtemp(path.join(temporary, "npm-"));
        const archive = await prepareNpmPlugin(entry, folder);
        const artifactFile = `${entry.releaseId}.tgz`;
        await writeFile(path.join(prepared, artifactFile), archive);
        plugins.push({
          pluginId: entry.pluginId, releaseId: entry.releaseId, id: entry.id, version: entry.version,
          artifactFile, artifactSha256: createHash("sha256").update(archive).digest("hex"), artifactBytes: archive.length,
          origin: { type: "npm", package: entry.package, version: entry.version, registry: "npmjs" },
        });
        continue;
      }
      const source = path.join(temporary, entry.pluginId);
      await git(["clone", "--quiet", "--no-checkout", `https://github.com/${entry.repository}.git`, source]);
      await git(["-c", "core.autocrlf=false", "-C", source, "checkout", "--quiet", entry.commit]);
      const actualCommit = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
      if (actualCommit !== entry.commit) throw new Error(`Unexpected commit for ${entry.repository}: ${actualCommit}`);
      await rm(path.join(source, ".git"), { recursive: true, force: true });
      if (entry.assets) await cp(path.resolve(repositoryRoot, entry.assets), path.join(source, "assets"), { recursive: true });

      // It ships as a package that only adds Skills, so it applies by itself.
      const converted = path.join(temporary, `${entry.pluginId}-package`);
      const conversion = await packageSkills({
        root: source,
        manifest: { name: entry.name, version: entry.version, description: entry.interface.shortDescription, skills: entry.skills, interface: entry.interface },
      }, converted, {
        id: `ohmygame/${entry.name}`,
        ...(entry.categories ? { categories: entry.categories } : {}),
      });
      if (!isAppWidePlugin(conversion.entry.manifest)) throw new Error(`${entry.repository} doesn't package as a plugin that applies by itself`);
      const archive = await createPluginArchive(converted);
      const artifactSha256 = createHash("sha256").update(archive).digest("hex");
      if (artifactSha256 !== entry.artifactSha256) {
        throw new Error(`Plugin archive checksum mismatch for ${entry.repository}: ${artifactSha256}`);
      }
      const artifactFile = `${entry.releaseId}.zip`;
      await writeFile(path.join(prepared, artifactFile), archive);
      plugins.push({
        pluginId: entry.pluginId,
        releaseId: entry.releaseId,
        id: conversion.entry.id,
        version: entry.version,
        artifactFile,
        artifactSha256,
        artifactBytes: archive.length,
        origin: { type: "github", repository: entry.repository, commit: entry.commit, ...(entry.release ? { release: entry.release } : {}) },
      });
    }
    const index: PreparedPluginIndex = { version: 1, plugins };
    if (!isPreparedPluginIndex(index)) throw new Error("Generated preinstalled Plugin index is invalid");
    await writeFile(path.join(prepared, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
    await writeFile(path.join(prepared, "lock.sha256"), `${expectedLockSha256}\n`);
    await replaceDirectory(prepared, destination);
    console.log(`Prepared ${plugins.length} preinstalled Plugin${plugins.length === 1 ? "" : "s"}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Downloads a pinned release from the mirror, or GitHub when the mirror
 * can't be reached, after checking the market signed it, and checks the
 * archive is the one signed and holds that plugin.
 */
async function prepareRelease(entry: LockedReleasePlugin, directory: string): Promise<Buffer> {
  // Checks the record's shape.
  readCatalog({ schema: 1, plugins: [{ id: entry.release.id, releases: [entry.release] }] });
  const { release } = entry;
  if (!isOfficialRepository(entry.repository) || !release.id.startsWith("ohmygame/") || !/^[0-9a-f]{40}$/.test(entry.commit) || !entry.tag)
    throw new Error(`Invalid pinned release ${entry.releaseId}`);
  verifyReleaseSignature(release, MARKET_RELEASE_KEYS);
  const archive = path.join(directory, "release.zip");
  const unpacked = path.join(directory, "package");
  await mkdir(unpacked);
  const root = await unpackRelease(release, archive, unpacked, async (file) => {
    for (const url of [release.url, ...(entry.github ? [entry.github] : [])]) {
      try {
        await downloadWithRetry(url, file, PLUGIN_ARCHIVE_MAX_BYTES, AbortSignal.timeout(300_000));
        return;
      } catch (cause) {
        if (url === (entry.github ?? release.url)) throw cause;
      }
    }
  });
  const checked = await indexPluginPackage(root);
  if (!checked.ok || checked.entry.id !== release.id || checked.entry.version !== release.version)
    throw new Error(`${entry.releaseId} doesn't hold ${release.id} ${release.version}`);
  return readFile(archive);
}

/**
 * Downloads the Skills `config/preinstalled-skills.json` pins from the
 * Skills market's mirror, and checks each is the archive the market signed.
 */
async function prepareSkills(destination: string): Promise<void> {
  const text = await readFile(path.join(repositoryRoot, "config", "preinstalled-skills.json"), "utf8");
  const skillLock: unknown = JSON.parse(text);
  if (!isPreinstalledSkillsLock(skillLock)) throw new Error("Invalid preinstalled Skills lock file");
  const expected = createHash("sha256").update(text).digest("hex");
  const isCurrent = async () => {
    try {
      if ((await readFile(path.join(destination, "lock.sha256"), "utf8")).trim() !== expected) return false;
      for (const { release } of skillLock.skills) {
        const archive = await readFile(path.join(destination, preinstalledSkillFile(release)));
        if (archive.length !== release.size || createHash("sha256").update(archive).digest("hex") !== release.sha256) return false;
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  if (await isCurrent()) {
    console.log(`Reusing ${skillLock.skills.length} prepared preinstalled Skills`);
    return;
  }
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = await mkdtemp(path.join(path.dirname(destination), "preinstalled-skills-build-"));
  try {
    for (const { release } of skillLock.skills) {
      if (!verifySkillRelease(release, SKILL_RELEASE_KEYS)) throw new Error(`${release.name}'s pinned release isn't signed with the app's key`);
      const file = path.join(temporary, preinstalledSkillFile(release));
      await downloadWithRetry(release.url, file, release.size, AbortSignal.timeout(300_000));
      const archive = await readFile(file);
      if (archive.length !== release.size || createHash("sha256").update(archive).digest("hex") !== release.sha256)
        throw new Error(`${release.name}'s download isn't the archive the market signed`);
    }
    await writeFile(path.join(temporary, "index.json"), `${JSON.stringify(skillLock, null, 2)}\n`);
    await writeFile(path.join(temporary, "lock.sha256"), `${expected}\n`);
    await replaceDirectory(temporary, destination);
    console.log(`Prepared ${skillLock.skills.length} preinstalled Skills`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function isCurrentOutput(directory: string, expectedLockSha256: string): Promise<boolean> {
  try {
    if ((await readFile(path.join(directory, "lock.sha256"), "utf8")).trim() !== expectedLockSha256) return false;
    const parsed: unknown = JSON.parse(await readFile(path.join(directory, "index.json"), "utf8"));
    if (!isPreparedPluginIndex(parsed) || parsed.plugins.length !== lock.plugins.length) return false;
    for (const plugin of parsed.plugins) {
      const artifact = await readFile(path.join(directory, plugin.artifactFile));
      if (artifact.length !== plugin.artifactBytes || createHash("sha256").update(artifact).digest("hex") !== plugin.artifactSha256) return false;
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return false;
    throw error;
  }
}

// A verified integration fixture for migration of an already-installed optional
// plugin. It does not join the preinstalled index or grant/install anything.
for (const pin of [...MINIMAX_MIGRATION_PACKAGES, ...SEEDANCE_MIGRATION_PACKAGES, ...MODEL3D_MIGRATION_PACKAGES, ...ELEVENLABS_MIGRATION_PACKAGES, ...DOUBAO_MIGRATION_PACKAGES]) {
  const migrationOutput = path.join(repositoryRoot, ".runtime", `${pin.pluginId}-packages`, pin.version);
  await mkdir(path.dirname(migrationOutput), { recursive: true });
  const migrationStage = await mkdtemp(path.join(repositoryRoot, ".runtime", `${pin.pluginId}-package-`));
  try {
    const filename = pin.type === "release" ? "release.zip" : "package.tgz";
    const archive = path.join(migrationStage, filename);
    try { await cp(path.join(migrationOutput, filename), archive); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      if (pin.type === "release") {
        await downloadWithRetry(pin.url, archive, pin.size, AbortSignal.timeout(300_000));
      } else {
        const download = await mkdtemp(path.join(migrationStage, "download-"));
        await writeFile(archive, await prepareNpmPlugin(pin, download));
        await rm(download, { recursive: true, force: true });
      }
    }
    const extraction = path.join(migrationStage, "verified");
    await mkdir(extraction);
    const root = pin.type === "release"
      ? await unpackRelease(pin, archive, extraction, async () => {})
      : await unpackPinnedNpmPlugin(pin, archive, extraction);
    if (pin.type === "release") {
      const checked = await indexPluginPackage(root);
      if (!checked.ok || checked.entry.digest !== pin.digest) throw new Error(`Unexpected package contents for ${pin.releaseId}`);
    }
    await rename(root, path.join(migrationStage, "source"));
    await rm(extraction, { recursive: true, force: true });
    await replaceDirectory(migrationStage, migrationOutput);
  } finally { await rm(migrationStage, { recursive: true, force: true }); }
}
