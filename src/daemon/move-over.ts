// beta.5.15: brings this app's projects, chats, settings, keys, plugins, MCP servers and Skills
// to Beta 6 through its own command line (`omg`), so Beta 6 keeps no code for this app's files.
// Every write into Beta 6 is additive: nothing already configured there is overwritten.
import { existsSync, realpathSync, statSync } from "node:fs";
import { cp, mkdir, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MoveOverReport, MoveOverUiPrefs } from "../shared/move-over.js";
import {
  archiveLegacyItems,
  exportLegacyBackupZip,
  freeFolder,
  migrateProjectChats,
  moveProjectCanvas,
  syncProjectMetadata,
  type MoveOverProjectInput,
} from "./move-over-projects.js";
import {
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
export { classifyLegacyPlugins, exportLegacyBackupZip };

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
  home?: string;
  env?: NodeJS.ProcessEnv;
}

/** Left behind when copying: installed again from package.json. */
const NOT_COPIED = new Set(["node_modules"]);
const VALID_OMG_BASENAMES = new Set(["omg", "omg.exe"]);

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

  const doneFile = path.join(options.dataDirectory, "moved-over.json");
  const done = ((await readJson(doneFile))?.projects ?? {}) as Record<string, string>;
  const saveDone = () =>
    writeAtomicText(doneFile, `${JSON.stringify({ version: 1, projects: done }, null, 2)}\n`);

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
  const cloudUrl =
    (await omg(options.omg, ["config", "get", "cloud.url"]).then(
      (data) => (typeof data.value === "string" && data.value.trim() ? data.value.trim() : undefined),
      () => undefined,
    )) ??
    (env.OMG_CLOUD_URL?.trim() || "https://ohmygame.ai");

  const pluginProjects: MoveOverProjectInput[] = [];
  const projectStars: { root: string; plugins: string[] }[] = [];
  const extraV3Plugins = new Set<string>();

  for (const project of options.projects) {
    if (project.type === "plugin") {
      if (existsSync(project.workspacePath)) pluginProjects.push(project);
      continue;
    }
    if (!existsSync(project.workspacePath)) continue;
    if (done[project.id] && existsSync(done[project.id]!)) {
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
      if (inApp) {
        // Out of this app's folder into an ordinary one, beside, then moved into place: a stop leaves no half project.
        root = freeFolder(into, project.name);
        await mkdir(into, { recursive: true });
        await rm(`${root}.moving`, { recursive: true, force: true });
        await cp(project.workspacePath, `${root}.moving`, {
          recursive: true,
          preserveTimestamps: true,
          verbatimSymlinks: true,
          filter: (source) => !NOT_COPIED.has(path.basename(source)),
        });
        await rename(`${root}.moving`, root);
      }
      const { designDoc } = await moveProjectCanvas(root, inApp);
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
      await saveDone();
      report.projects.push(targetRoot);
    } catch (cause) {
      report.failed.push(`${project.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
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
  return report;
}
