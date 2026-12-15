// beta.5.15: brings this app's projects, chats, settings, keys, plugins, MCP servers and Skills
// to Beta 6 through its own command line (`omg`), so Beta 6 keeps no code for this app's files.
// Every write into Beta 6 is additive: nothing already configured there is overwritten.
import { constants as fsConstants, existsSync, realpathSync, statSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, readdir, readlink, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MoveOverGuideResult, MoveOverReport, MoveOverUiPrefs } from "../shared/move-over.js";
import {
  archiveLegacyItems,
  exportLegacyBackupZip,
  freeFolder,
  migrateProjectChats,
  moveProjectCanvas,
  syncProjectMetadata,
  writeMigrationGuideMarkdown,
  type MoveOverProjectInput,
  type UnmigratedPluginInput,
} from "./move-over-projects.js";
import {
  availableDiskBytes,
  classifyLegacyPlugins,
  migrateSettings,
  omg,
  readJson,
  redactReportSecrets,
  writeAtomicText,
  type MoveOverInstalledPlugin,
  type MoveOverMcpServer,
} from "./move-over-settings.js";

export type MoveOverProject = MoveOverProjectInput;
export type { MoveOverInstalledPlugin, MoveOverMcpServer };
export { classifyLegacyPlugins, exportLegacyBackupZip, writeMigrationGuideMarkdown };

export interface MoveOverOptions {
  omg: string;
  dataDirectory: string;
  piAgentDirectory: string;
  projects: MoveOverProjectInput[];
  /** Writes the project's canvas as this version does, as opening it would. */
  upgradeCanvas: (project: MoveOverProjectInput) => Promise<void>;
  /** Plugins' keys: the plugin's id, the field's name and its value. */
  pluginSecrets: () => { plugin: string; name: string; value: string }[];
  /** Installed legacy plugins, for v3 market reinstall and legacy archiving. */
  installedPlugins?: MoveOverInstalledPlugin[];
  /** Legacy MCP connections resolved with their env variables and headers. */
  mcpServers?: MoveOverMcpServer[];
  /** Renderer UI preferences kept in legacy localStorage. */
  uiPrefs?: MoveOverUiPrefs;
  /** The proxy set by hand, when one is. */
  proxy?: string;
  /** Comma-separated proxy bypass list, when set. */
  proxyBypass?: string;
  /** Custom projects folder from legacy Settings -> General -> Project location. */
  projectsFolder?: string;
  /** Whether the legacy external MCP server was enabled. */
  externalMcpEnabled?: boolean;
  /** Signed-in cloud user id, used as publisherId when migrating share.json. */
  publisherId?: string;
  /** Optional test hook overriding available free disk space in bytes for a target directory. */
  freeSpaceBytes?: (directory: string) => Promise<number | undefined>;
  /** Optional test hook controlling whether zero-space APFS copy-on-write cloning is attempted. */
  allowClone?: boolean;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

/** Left behind when copying: installed again from package.json. */
const NOT_COPIED = new Set(["node_modules"]);
const VALID_OMG_BASENAMES = new Set(["omg", "omg.exe"]);
const MOVING_MARKER = ".ohmygame-moving";
const MIN_COPY_HEADROOM_BYTES = 512 * 1024 * 1024;
const GUIDE_FILENAME = "OhMyGame-v5-migration-guide.md";
const DONE_FILENAME = "moved-over.json";

class CloneUnsupportedError extends Error {}

/** Reads `moved-over.json` state and writes a standalone Markdown guide (works even offline before Beta 6 is installed). */
export async function exportMigrationGuide(options: {
  outputPath: string;
  dataDirectory: string;
  piAgentDirectory: string;
  targetProjectsFolder: string;
  projects: MoveOverProjectInput[];
  unmigratedPlugins: UnmigratedPluginInput[];
}): Promise<MoveOverGuideResult> {
  const saved = (await readJson(path.join(options.dataDirectory, DONE_FILENAME))) ?? {};
  const migrated = (saved.projects && typeof saved.projects === "object" ? saved.projects : {}) as Record<string, string>;
  const keptInPlace = new Set<string>(
    Array.isArray(saved.keptInPlace) ? saved.keptInPlace.filter((id: unknown): id is string => typeof id === "string") : [],
  );
  return writeMigrationGuideMarkdown({
    ...options,
    migrated,
    keptInPlace,
  });
}

async function measureDirectoryBytes(directory: string): Promise<number> {
  let total = 0;
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (NOT_COPIED.has(entry.name)) continue;
    const full = path.join(directory, entry.name);
    const st = await lstat(full).catch(() => undefined);
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) total += await measureDirectoryBytes(full);
    else if (st.isFile()) total += st.size;
  }
  return total;
}

async function cloneDirectoryTree(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    if (NOT_COPIED.has(entry.name)) continue;
    const src = path.join(source, entry.name);
    const dst = path.join(destination, entry.name);
    const st = await lstat(src);
    if (st.isSymbolicLink()) {
      await symlink(await readlink(src), dst);
    } else if (st.isDirectory()) {
      await cloneDirectoryTree(src, dst);
      await utimes(dst, st.atime, st.mtime).catch(() => {});
    } else if (st.isFile()) {
      try {
        await copyFile(src, dst, fsConstants.COPYFILE_FICLONE_FORCE);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "EINVAL" || code === "EPERM" || code === "ENOSYS") {
          throw new CloneUnsupportedError(code);
        }
        throw cause;
      }
      await utimes(dst, st.atime, st.mtime).catch(() => {});
    }
  }
}

function sameDevice(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

async function cleanupStaleMovingDirs(parent: string): Promise<void> {
  if (!existsSync(parent)) return;
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".moving")) continue;
    const candidate = path.join(parent, entry.name);
    if (existsSync(path.join(candidate, MOVING_MARKER))) {
      await rm(candidate, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function isNoSpaceError(cause: unknown): boolean {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}

function standardOmgCandidates(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    return [
      path.join(local, "OhMyGame", "bin", "omg.exe"),
      path.join(local, "omg", "bin", "omg.exe"),
    ];
  }
  if (platform === "darwin") {
    return [
      ...(env.OMG_APPS_DIR?.trim() ? [path.join(env.OMG_APPS_DIR.trim(), "OhMyGame.app", "Contents", "MacOS", "omg")] : []),
      "/Applications/OhMyGame.app/Contents/MacOS/omg",
      path.join(home, "Applications", "OhMyGame.app", "Contents", "MacOS", "omg"),
    ];
  }
  return [path.join(env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "omg", "bin", "omg")];
}

/** The new app's `omg`, as Beta 6's installer leaves it. */
export function newOmg(home = os.homedir(), platform = process.platform, env = process.env): string {
  const candidates = standardOmgCandidates(home, platform, env);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  if (platform === "darwin") return path.join(home, "Applications", "OhMyGame.app", "Contents", "MacOS", "omg");
  return candidates[0]!;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isRegularFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Whether `binaryPath` is a staged upgrade binary inside `<tmpdir>/ohmygame-upgrade-*`. */
export function isStagedOmgBinary(binaryPath: string): boolean {
  const realTarget = safeRealpath(binaryPath);
  const realTmp = safeRealpath(os.tmpdir());
  const relative = path.relative(realTmp, realTarget);
  const firstSegment = relative.split(path.sep)[0] ?? "";
  return Boolean(
    relative &&
      !relative.startsWith("..") &&
      !path.isAbsolute(relative) &&
      firstSegment.startsWith("ohmygame-upgrade-"),
  );
}

/**
 * Validates an optional caller-supplied `omg` binary path.
 * Accepts only a standard Beta 6 install path or a staged binary inside `<tmpdir>/ohmygame-upgrade-*`
 * whose basename is `omg` or `omg.exe` and that exists as a regular file on disk.
 */
export function resolveOmgBinary(
  requestedPath: string | undefined,
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
): string | undefined {
  if (!requestedPath?.trim()) {
    const standard = newOmg(home, platform, env);
    return isRegularFile(standard) ? standard : undefined;
  }
  const resolved = path.resolve(requestedPath.trim());
  if (!existsSync(resolved)) return undefined;
  const realTarget = safeRealpath(resolved);
  if (!isRegularFile(realTarget)) return undefined;

  const base = path.basename(realTarget).toLowerCase();
  const requestedBase = path.basename(resolved).toLowerCase();
  if (!VALID_OMG_BASENAMES.has(base) || !VALID_OMG_BASENAMES.has(requestedBase)) return undefined;

  for (const candidate of standardOmgCandidates(home, platform, env)) {
    if (samePath(realTarget, safeRealpath(candidate), platform)) return realTarget;
  }

  if (isStagedOmgBinary(realTarget)) {
    return realTarget;
  }
  return undefined;
}

/** Brings over what isn't there yet; again later, only what is new. */
export async function moveOver(options: MoveOverOptions): Promise<MoveOverReport> {
  // An engine `omg` starts here inherits this daemon's environment (ELECTRON_RUN_AS_NODE, this app's runtime first on
  // PATH, …), and the new app would go on using it: one this started is stopped, so the new app starts its own.
  const running = await omg(options.omg, ["status", "--no-start"]).then(
    () => true,
    () => false,
  );
  try {
    return await moveOverInto(options);
  } finally {
    if (!running) await omg(options.omg, ["stop", "--no-start"]).catch(() => {});
  }
}

async function moveOverInto(options: MoveOverOptions): Promise<MoveOverReport> {
  const report: MoveOverReport = {
    projects: [],
    chats: 0,
    keys: [],
    providers: [],
    plugins: [],
    skills: [],
    mcpServers: [],
    proxy: false,
    failed: [],
  };
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;

  const doneFile = path.join(options.dataDirectory, DONE_FILENAME);
  const savedState = (await readJson(doneFile)) ?? {};
  const done = (savedState.projects ?? {}) as Record<string, string>;
  const inProgress = (savedState.inProgress ?? {}) as Record<string, string>;
  const keptInPlaceIds = new Set<string>(Array.isArray(savedState.keptInPlace) ? savedState.keptInPlace.filter((id: unknown): id is string => typeof id === "string") : []);
  const saveDone = () =>
    writeAtomicText(
      doneFile,
      `${JSON.stringify(
        {
          version: 1,
          projects: done,
          ...(Object.keys(inProgress).length > 0 ? { inProgress } : {}),
          ...(keptInPlaceIds.size > 0 ? { keptInPlace: [...keptInPlaceIds] } : {}),
        },
        null,
        2,
      )}\n`,
    );

  // Resolve target projects folder (migrating legacy custom location into Beta 6 when unset).
  const legacyFolder =
    options.projectsFolder?.trim() ||
    ((await readJson(path.join(options.dataDirectory, "project-location.json")))?.location as string | undefined)?.trim() ||
    undefined;
  let beta6Folder: string | undefined;
  let projectsFolderHandled = false;
  const folderQuery = await omg(options.omg, ["config", "get", "projects.folder"]).then(
    (data) => ({ ok: true as const, value: typeof data.value === "string" && data.value.trim() ? data.value.trim() : undefined }),
    () => ({ ok: false as const, value: undefined }),
  );
  if (folderQuery.ok) {
    beta6Folder = folderQuery.value;
    if (beta6Folder) {
      projectsFolderHandled = true;
    } else if (legacyFolder) {
      await omg(options.omg, ["config", "set"], { key: "projects.folder", value: legacyFolder }).then(
        () => {
          beta6Folder = legacyFolder;
          projectsFolderHandled = true;
        },
        (cause: unknown) => {
          report.failed.push(`projects.folder: ${cause instanceof Error ? cause.message : String(cause)}`);
          projectsFolderHandled = true;
        },
      );
    }
  }
  const into = beta6Folder || legacyFolder || path.join(home, "Games");
  const ownFolder = path.join(options.dataDirectory, "projects") + path.sep;
  await cleanupStaleMovingDirs(into);
  const getFreeSpace = options.freeSpaceBytes ?? availableDiskBytes;
  const allowClone = options.allowClone ?? process.platform === "darwin";

  const stageCopyProject = async (
    projectId: string,
    candidate: string,
    copyInto: (movingDir: string) => Promise<void>,
  ): Promise<void> => {
    const movingDir = `${candidate}.moving`;
    await rm(movingDir, { recursive: true, force: true });
    try {
      await mkdir(movingDir, { recursive: true });
      await writeFile(path.join(movingDir, MOVING_MARKER), `${projectId}\n`, "utf8");
      await copyInto(movingDir);
      await rm(path.join(movingDir, MOVING_MARKER), { force: true });
      inProgress[projectId] = candidate;
      await saveDone();
      await rename(movingDir, candidate);
    } catch (cause) {
      await rm(movingDir, { recursive: true, force: true }).catch(() => {});
      delete inProgress[projectId];
      throw cause;
    }
  };

  const cloudUrl =
    (await omg(options.omg, ["config", "get", "cloud.url"]).then(
      (data) => (typeof data.value === "string" && data.value.trim() ? data.value.trim() : undefined),
      () => undefined,
    )) ??
    (env.OMG_CLOUD_URL?.trim() || "https://ohmygame.ai");

  const pluginProjects: MoveOverProjectInput[] = [];
  const projectStars: { root: string; plugins: string[] }[] = [];
  const extraV3Plugins = new Set<string>();
  const keptInPlaceNames: string[] = [];

  for (const project of options.projects) {
    if (project.type === "plugin") {
      if (existsSync(project.workspacePath)) pluginProjects.push(project);
      continue;
    }
    if (!existsSync(project.workspacePath)) continue;
    if (done[project.id] && existsSync(done[project.id]!)) {
      if (inProgress[project.id]) {
        delete inProgress[project.id];
        await saveDone();
      }
      try {
        const chats = await migrateProjectChats(project, done[project.id]!);
        report.chats += chats.migrated;
        report.failed.push(...chats.failed);
      } catch (cause) {
        report.failed.push(`${project.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      continue;
    }
    try {
      // Beta 6 reads only the canvas as this version writes it: a project whose canvas can't be brought up to
      // date waits, and comes the next time.
      try {
        await options.upgradeCanvas(project);
      } catch (cause) {
        report.failed.push(`${project.name}: its canvas can't be updated, so it stays here for now (${(cause as Error).message})`);
        continue;
      }
      const inApp = project.workspacePath.startsWith(ownFolder);
      let root = project.workspacePath;
      let copiedOut = false;
      if (inApp) {
        const resumed = inProgress[project.id];
        if (resumed && existsSync(resumed)) {
          // A prior run finished renaming into place before exiting; resume it without duplicating.
          root = resumed;
          copiedOut = true;
        } else {
          await mkdir(into, { recursive: true });
          const candidate = freeFolder(into, project.name);
          const keepInPlace = () => {
            keptInPlaceIds.add(project.id);
            keptInPlaceNames.push(project.name);
          };

          let handled = false;
          if (allowClone && sameDevice(project.workspacePath, into)) {
            try {
              await stageCopyProject(project.id, candidate, (movingDir) =>
                cloneDirectoryTree(project.workspacePath, movingDir),
              );
              root = candidate;
              copiedOut = true;
              handled = true;
            } catch (cause) {
              if (cause instanceof CloneUnsupportedError) {
                // Non-CoW filesystem: fall through to disk-space-checked copy below.
              } else if (isNoSpaceError(cause)) {
                keepInPlace();
                handled = true;
              } else {
                throw cause;
              }
            }
          }

          if (!handled) {
            const [neededBytes, freeBytes] = await Promise.all([
              measureDirectoryBytes(project.workspacePath),
              getFreeSpace(into),
            ]);
            if (freeBytes !== undefined && freeBytes < neededBytes + MIN_COPY_HEADROOM_BYTES) {
              // Not enough disk space to duplicate a large game: register it in place with zero extra bytes.
              keepInPlace();
            } else {
              try {
                await stageCopyProject(project.id, candidate, (movingDir) =>
                  cp(project.workspacePath, movingDir, {
                    recursive: true,
                    preserveTimestamps: true,
                    verbatimSymlinks: true,
                    filter: (source) => !NOT_COPIED.has(path.basename(source)),
                  }),
                );
                root = candidate;
                copiedOut = true;
              } catch (cause) {
                if (isNoSpaceError(cause)) keepInPlace();
                else throw cause;
              }
            }
          }
        }
      }
      const { designDoc } = await moveProjectCanvas(root, copiedOut);
      const starred = await syncProjectMetadata(root, project, designDoc, {
        cloudUrl,
        publisherId: options.publisherId,
      });
      const { root: listed } = await omg(options.omg, ["init"], undefined, root);
      const targetRoot = (listed as string | undefined) ?? root;
      const chats = await migrateProjectChats(project, targetRoot);
      report.chats += chats.migrated;
      report.failed.push(...chats.failed);
      if (starred.length) {
        projectStars.push({ root: targetRoot, plugins: starred });
        for (const name of starred) extraV3Plugins.add(name);
      }
      done[project.id] = targetRoot;
      delete inProgress[project.id];
      await saveDone();
      report.projects.push(targetRoot);
    } catch (cause) {
      report.failed.push(`${project.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  if (keptInPlaceNames.length > 0) {
    report.keptInPlace = keptInPlaceNames;
  }

  const { unmigratedPlugins, secrets } = await migrateSettings({
    omg: options.omg,
    dataDirectory: options.dataDirectory,
    piAgentDirectory: options.piAgentDirectory,
    pluginSecrets: options.pluginSecrets,
    installedPlugins: options.installedPlugins,
    extraV3Plugins: [...extraV3Plugins],
    projectStars,
    mcpServers: options.mcpServers,
    uiPrefs: options.uiPrefs,
    proxy: options.proxy,
    proxyBypass: options.proxyBypass,
    projectsFolder: legacyFolder,
    projectsFolderHandled,
    externalMcpEnabled: options.externalMcpEnabled,
    stagedBinary: isStagedOmgBinary(options.omg),
    home,
    env,
    report,
  });

  if (pluginProjects.length || unmigratedPlugins.length) {
    try {
      const archivePath = await archiveLegacyItems({
        into,
        pluginProjects,
        unmigratedPlugins,
      });
      if (archivePath) report.archivePath = archivePath;
    } catch (cause) {
      report.failed.push(`legacy archive: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  // An error may quote what it was given: no key, token, header, env secret or proxy password leaves in the report.
  report.failed = redactReportSecrets(report.failed, secrets);

  // Always write a lightweight Markdown inventory (no secrets, never copies game files) so users can locate every project.
  const guideTargets = [path.join(into, GUIDE_FILENAME), path.join(options.dataDirectory, GUIDE_FILENAME)];
  for (const guidePath of guideTargets) {
    try {
      await writeMigrationGuideMarkdown({
        outputPath: guidePath,
        dataDirectory: options.dataDirectory,
        piAgentDirectory: options.piAgentDirectory,
        targetProjectsFolder: into,
        projects: options.projects,
        migrated: done,
        keptInPlace: keptInPlaceIds,
        ...(report.archivePath ? { archivePath: report.archivePath } : {}),
        unmigratedPlugins,
        failed: report.failed,
      });
      report.guidePath = guidePath;
      break;
    } catch {
      // Try fallback location; never block switching to Beta 6 over the optional guide file.
    }
  }

  return report;
}
