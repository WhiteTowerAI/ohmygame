// compat: since 0.0.0-beta.6.3, remove from 0.0.0-beta.8 and 2027-03-01. Bridges pre-redesign (beta.5) project metadata, covers, startupDirectory, moved-over.json mappings, and Electron userData/data workspaces so degraded deployments can self-heal.
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isInsidePath, userHome } from "../core/relative.ts";
import { parseJson } from "../core/stored.ts";
import { PRODUCTION_CLOUD } from "./sdk.ts";

export interface LegacyPublication {
  gameId: string;
  deploymentId?: string;
  playUrl?: string;
  pageUrl?: string;
  /** Validated ISO timestamp from beta.5 PublicationState, or "" when absent/unparseable. */
  publishedAt: string;
  title?: string;
  description?: string;
  name?: string;
}

export interface LegacyWorkspaceMetadata {
  name?: string;
  startupDirectory?: string;
  publication?: LegacyPublication;
}

export interface LegacyDiscoveredProject {
  root: string;
  startupDirectory?: string;
  publication: LegacyPublication;
}

interface LegacyWorkspaceFallback {
  publication?: LegacyPublication;
  startupDirectory?: string;
  title?: string;
}

interface LegacyElectronIndex {
  byWorkspaceRoot: Map<string, LegacyWorkspaceFallback>;
  /** Fallback by beta.5 project UUID when a managed workspace was manually moved out (leaving its local loopback project UUID in multiplayer.json). */
  byOrphanProjectId: Map<string, LegacyWorkspaceFallback>;
  migratedRoots: string[];
  managedRoots: string[];
}

const LEGACY_COVER_CANDIDATES = [
  ".ohmygame/cover.webp",
  ".ohmygame/cover-frozen.webp",
  ".ohmygame/local/cover-auto.webp",
] as const;

const PREBUILT_OUTPUT_DIRS = ["dist", "build", "out", ".ohmygame/build"] as const;

const LEGACY_CANVAS_ROOT_FILES = new Set([
  "canvas/index.json",
  "canvas/assets.json",
  "canvas/jobs.json",
  "canvas/agents.md",
  "canvas/readme.md",
  "canvas/readme.markdown",
]);

function normalizeOrigin(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Accepts both the canonical `beta.6` cloud origin and, when connected to OhMyGame's production cloud,
 * the apex / `www.` origin that `beta.5.15`'s `move-over-projects` wrote as its default `cloud` field in `share.json`.
 */
export function matchesSharedCloudUrl(savedCloud: string | undefined, currentCloud: string): boolean {
  if (typeof savedCloud !== "string" || !savedCloud.trim()) return false;
  const saved = normalizeOrigin(savedCloud);
  const current = normalizeOrigin(currentCloud);
  if (saved === current) return true;
  if (current !== normalizeOrigin(PRODUCTION_CLOUD)) return false;
  try {
    const parsed = new URL(current);
    const apexHost = parsed.hostname.replace(/^cloud\./i, "");
    if (!apexHost || apexHost === parsed.hostname) return false;
    return saved === `${parsed.protocol}//${apexHost}` || saved === `${parsed.protocol}//www.${apexHost}`;
  } catch {
    return false;
  }
}

/**
 * True when `relativePath` (POSIX relative to the project root) is one of `beta.5`'s root `canvas/` Asset Canvas
 * design/board metadata files (which moved into `.ohmygame/canvas/` in `beta.6`), leaving actual game assets/code under
 * `canvas/` untouched.
 */
export function isLegacyDesignCanvasPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/^\/+/, "").toLowerCase();
  if (!normalized.startsWith("canvas/")) return false;
  if (LEGACY_CANVAS_ROOT_FILES.has(normalized)) return true;
  return (
    /^canvas\/(?:boards|editor|tables)\/[^/]+\.json$/.test(normalized) ||
    /^canvas\/documents\/[^/]+\.(?:md|markdown)$/.test(normalized) ||
    /^canvas\/schemas\/[^/]+\.schema\.json$/.test(normalized)
  );
}

/** Validates a `beta.5` relative `startupDirectory` value, rejecting absolute, drive-prefixed, or traversal segments. */
export function normalizeLegacyStartupDirectory(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (!cleaned || cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) return undefined;
  const segments = cleaned.split("/");
  if (segments.some((part) => !part || part === "." || part === "..")) return undefined;
  return segments.join("/");
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function parseLegacyPublication(raw: unknown): LegacyPublication | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const gameId = optionalTrimmed(record.gameId);
  if (!gameId || gameId.startsWith("local-")) return undefined;
  const rawPublishedAt = optionalTrimmed(record.publishedAt);
  const publishedAt = rawPublishedAt && Number.isFinite(Date.parse(rawPublishedAt)) ? rawPublishedAt : "";
  const deploymentId = optionalTrimmed(record.deploymentId);
  const playUrl = optionalTrimmed(record.playUrl);
  const pageUrl = optionalTrimmed(record.pageUrl);
  const title = optionalTrimmed(record.title);
  const description = typeof record.description === "string" ? record.description.trim() : undefined;
  const name = optionalTrimmed(record.name);
  return {
    gameId,
    publishedAt,
    ...(deploymentId ? { deploymentId } : {}),
    ...(playUrl ? { playUrl } : {}),
    ...(pageUrl ? { pageUrl } : {}),
    ...(title ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(name ? { name } : {}),
  };
}

async function readSafeJsonObject(root: string, relativeFile: string): Promise<Record<string, unknown> | undefined> {
  const rootReal = await realpath(root).catch(() => undefined);
  if (!rootReal) return undefined;
  const full = path.join(rootReal, ...relativeFile.split("/"));
  const info = await lstat(full).catch(() => undefined);
  if (!info || !info.isFile() || info.isSymbolicLink()) return undefined;
  const fileReal = await realpath(full).catch(() => undefined);
  if (!fileReal || !isInsidePath(rootReal, fileReal)) return undefined;
  try {
    const parsed = parseJson(await readFile(fileReal, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads `<workspaceRoot>/.ohmygame/settings.json` written by `beta.5` projects. */
export async function readLegacyWorkspaceMetadata(workspaceRoot: string): Promise<LegacyWorkspaceMetadata | undefined> {
  const parsed = await readSafeJsonObject(workspaceRoot, ".ohmygame/settings.json");
  if (!parsed) return undefined;
  const name = optionalTrimmed(parsed.name);
  const startupDirectory = normalizeLegacyStartupDirectory(parsed.startupDirectory);
  const publication = parseLegacyPublication(parsed.publication);
  if (!name && !startupDirectory && !publication) return undefined;
  return {
    ...(name ? { name } : {}),
    ...(startupDirectory ? { startupDirectory } : {}),
    ...(publication ? { publication } : {}),
  };
}

/** Finds a WebP cover saved by `beta.5` inside `.ohmygame/` when no `beta.6` cover or playtest screenshot exists. */
export async function legacyShareCover(workspaceRoot: string): Promise<string | undefined> {
  const rootReal = await realpath(workspaceRoot).catch(() => undefined);
  if (!rootReal) return undefined;
  const metaDir = path.join(rootReal, ".ohmygame");
  const metaInfo = await lstat(metaDir).catch(() => undefined);
  if (!metaInfo || !metaInfo.isDirectory() || metaInfo.isSymbolicLink()) return undefined;
  for (const rel of LEGACY_COVER_CANDIDATES) {
    const candidate = path.join(rootReal, ...rel.split("/"));
    const info = await lstat(candidate).catch(() => undefined);
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
    const candidateReal = await realpath(candidate).catch(() => undefined);
    if (candidateReal && isInsidePath(rootReal, candidateReal)) return candidateReal;
  }
  return undefined;
}

function looksLikePlayableDir(dir: string): boolean {
  return (
    existsSync(path.join(dir, "index.html")) ||
    existsSync(path.join(dir, "package.json")) ||
    existsSync(path.join(dir, "dist", "index.html")) ||
    existsSync(path.join(dir, "build", "index.html")) ||
    existsSync(path.join(dir, "out", "index.html")) ||
    existsSync(path.join(dir, ".ohmygame", "build"))
  );
}

/**
 * Default OS-specific Electron daemon `dataDirectory` paths used by `OhMyGame` `v0.0.0-beta.5.x`.
 * In `beta.5` (`src/desktop/main.ts`), `main.ts` passed `path.join(app.getPath("userData"), "data")` as `OHMYGAME_DATA_DIR`,
 * so `projects/<id>/project.json`, `moved-over.json`, and `project-location.json` live under `<userData>/data/`
 * (while `<userData>` itself is also checked as a fallback for direct `OHMYGAME_DATA_DIR` / test layouts).
 */
export function defaultLegacyElectronDataDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = userHome(),
): string[] {
  const userDataBases: string[] = [];
  if (platform === "darwin") {
    userDataBases.push(path.join(homedir, "Library", "Application Support", "OhMyGame"));
    userDataBases.push(path.join(homedir, "Library", "Application Support", "ohmygame"));
  } else if (platform === "win32") {
    if (env.APPDATA?.trim()) {
      userDataBases.push(path.join(env.APPDATA.trim(), "OhMyGame"));
      userDataBases.push(path.join(env.APPDATA.trim(), "ohmygame"));
    }
    userDataBases.push(path.join(homedir, "AppData", "Roaming", "OhMyGame"));
    userDataBases.push(path.join(homedir, "AppData", "Roaming", "ohmygame"));
  } else {
    if (env.XDG_CONFIG_HOME?.trim()) {
      userDataBases.push(path.join(env.XDG_CONFIG_HOME.trim(), "OhMyGame"));
      userDataBases.push(path.join(env.XDG_CONFIG_HOME.trim(), "ohmygame"));
    }
    userDataBases.push(path.join(homedir, ".config", "OhMyGame"));
    userDataBases.push(path.join(homedir, ".config", "ohmygame"));
  }

  const raw: string[] = [];
  if (env.OHMYGAME_DATA_DIR?.trim()) raw.push(env.OHMYGAME_DATA_DIR.trim());
  for (const base of userDataBases) {
    raw.push(path.join(base, "data"));
    raw.push(base);
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dir of raw) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    unique.push(resolved);
  }
  return unique;
}

function pickNewerPublication(a: LegacyPublication | undefined, b: LegacyPublication | undefined): LegacyPublication | undefined {
  if (!a) return b;
  if (!b) return a;
  const timeA = a.publishedAt ? Date.parse(a.publishedAt) : -1;
  const timeB = b.publishedAt ? Date.parse(b.publishedAt) : -1;
  return timeB > timeA ? b : a;
}

function mergeWorkspaceFallback(
  existing: LegacyWorkspaceFallback | undefined,
  incoming: LegacyWorkspaceFallback,
): LegacyWorkspaceFallback {
  if (!existing) return incoming;
  const nextPub = pickNewerPublication(existing.publication, incoming.publication);
  const preferIncoming = nextPub !== undefined && nextPub === incoming.publication && nextPub !== existing.publication;
  const nextStartup = preferIncoming
    ? incoming.startupDirectory ?? existing.startupDirectory
    : existing.startupDirectory ?? incoming.startupDirectory;
  const nextTitle = preferIncoming ? incoming.title ?? existing.title : existing.title ?? incoming.title;
  return {
    ...(nextPub ? { publication: nextPub } : {}),
    ...(nextStartup ? { startupDirectory: nextStartup } : {}),
    ...(nextTitle ? { title: nextTitle } : {}),
  };
}

async function resolveExistingDir(target: string | undefined): Promise<string | undefined> {
  if (!target) return undefined;
  const real = await realpath(target).catch(() => undefined);
  if (!real) return undefined;
  const info = await stat(real).catch(() => undefined);
  return info?.isDirectory() ? real : undefined;
}

function isLoopbackAddress(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * Extracts the `beta.5` local project UUID written into `multiplayer.json` or `public/manifest.json` when a game
 * configured local loopback rooms/saves (`http://127.0.0.1:43139`). Used only as a last-resort link when the original
 * Electron `workspace/` directory was moved out manually without `moved-over.json`.
 */
async function readLocalLoopbackProjectId(realRoot: string): Promise<string | undefined> {
  for (const rel of ["multiplayer.json", "public/manifest.json", "manifest.json"] as const) {
    const obj = await readSafeJsonObject(realRoot, rel);
    if (!obj) continue;
    const mp = obj.multiplayer;
    if (mp && typeof mp === "object" && !Array.isArray(mp)) {
      const mpRec = mp as Record<string, unknown>;
      const id = optionalTrimmed(mpRec.gameId);
      if (id && isLoopbackAddress(mpRec.serverUrl)) return id;
    }
    const cloud = obj.cloud;
    if (cloud && typeof cloud === "object" && !Array.isArray(cloud)) {
      const cloudRec = cloud as Record<string, unknown>;
      const id = optionalTrimmed(cloudRec.gameId);
      if (id && isLoopbackAddress(cloudRec.serverUrl)) return id;
    }
  }
  return undefined;
}

/** Reads `<dataDir>/moved-over.json` written by `beta.5.15`'s `move-over` (`projects: { [legacyProjectId]: migratedBeta6Root }`). */
async function readMovedOverProjects(dataDir: string): Promise<Map<string, string>> {
  const file = path.join(dataDir, "moved-over.json");
  const info = await lstat(file).catch(() => undefined);
  if (!info || !info.isFile() || info.isSymbolicLink()) return new Map();
  try {
    const parsed = parseJson(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const projects = (parsed as Record<string, unknown>).projects;
    if (!projects || typeof projects !== "object" || Array.isArray(projects)) return new Map();
    const mapping = new Map<string, string>();
    for (const [id, rawTarget] of Object.entries(projects as Record<string, unknown>)) {
      const target = optionalTrimmed(rawTarget);
      if (!id || !target || !path.isAbsolute(target)) continue;
      const realTarget = await resolveExistingDir(target);
      if (realTarget) mapping.set(id, realTarget);
    }
    return mapping;
  } catch {
    return new Map();
  }
}

/**
 * Indexes `beta.5` Electron `dataDirectory` project records (`projects/<id>/project.json`) together with `beta.5.15`
 * `moved-over.json` workspace destinations. In `beta.5`, `publication` was persisted in `project.json` (never in
 * `.ohmygame/settings.json`), and `move-over` skipped writing `.ohmygame/share.json` whenever `cloudUserId` was unset.
 */
async function loadLegacyElectronIndex(legacyDataDirs: readonly string[]): Promise<LegacyElectronIndex> {
  const byWorkspaceRoot = new Map<string, LegacyWorkspaceFallback>();
  const byOrphanProjectId = new Map<string, LegacyWorkspaceFallback>();
  const migratedRoots: string[] = [];
  const managedRoots: string[] = [];
  const seenDataDirs = new Set<string>();
  const seenMigrated = new Set<string>();
  const seenManaged = new Set<string>();

  for (const rawDataDir of legacyDataDirs) {
    const dataDir = await resolveExistingDir(rawDataDir);
    if (!dataDir || seenDataDirs.has(dataDir)) continue;
    seenDataDirs.add(dataDir);

    const [movedOver, entries] = await Promise.all([
      readMovedOverProjects(dataDir),
      readdir(path.join(dataDir, "projects"), { withFileTypes: true }).catch(() => []),
    ]);

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const projectDir = path.join(dataDir, "projects", entry.name);
      const projectFile = path.join(projectDir, "project.json");
      const fileInfo = await lstat(projectFile).catch(() => undefined);
      let rawProject: Record<string, unknown> | undefined;
      if (fileInfo?.isFile() && !fileInfo.isSymbolicLink()) {
        try {
          const parsed = parseJson(await readFile(projectFile, "utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rawProject = parsed as Record<string, unknown>;
        } catch {
          rawProject = undefined;
        }
      }
      if (rawProject?.type === "plugin") continue;

      const nestedSettings =
        rawProject?.settings && typeof rawProject.settings === "object" && !Array.isArray(rawProject.settings)
          ? (rawProject.settings as Record<string, unknown>)
          : undefined;
      const publication =
        parseLegacyPublication(rawProject?.publication) ?? parseLegacyPublication(nestedSettings?.publication);
      const startupDirectory =
        normalizeLegacyStartupDirectory(nestedSettings?.startupDirectory) ??
        normalizeLegacyStartupDirectory(rawProject?.startupDirectory);
      const title = optionalTrimmed(rawProject?.name) ?? optionalTrimmed(nestedSettings?.name);
      const fallback: LegacyWorkspaceFallback = {
        ...(publication ? { publication } : {}),
        ...(startupDirectory ? { startupDirectory } : {}),
        ...(title ? { title } : {}),
      };
      const hasFallback = Boolean(publication || startupDirectory || title);

      const configuredWorkspace = optionalTrimmed(rawProject?.workspacePath);
      const movedRoot = movedOver.get(entry.name);
      const externalRoot = configuredWorkspace ? await resolveExistingDir(path.resolve(projectDir, configuredWorkspace)) : undefined;
      const managedRoot = !configuredWorkspace ? await resolveExistingDir(path.join(projectDir, "workspace")) : undefined;

      for (const activeRoot of [movedRoot, externalRoot]) {
        if (!activeRoot) continue;
        if (hasFallback) {
          byWorkspaceRoot.set(activeRoot, mergeWorkspaceFallback(byWorkspaceRoot.get(activeRoot), fallback));
        }
        if (!seenMigrated.has(activeRoot)) {
          seenMigrated.add(activeRoot);
          migratedRoots.push(activeRoot);
        }
      }

      if (managedRoot) {
        if (hasFallback) {
          byWorkspaceRoot.set(managedRoot, mergeWorkspaceFallback(byWorkspaceRoot.get(managedRoot), fallback));
        }
        if (!seenManaged.has(managedRoot)) {
          seenManaged.add(managedRoot);
          managedRoots.push(managedRoot);
        }
      } else if (!movedRoot && !externalRoot && hasFallback) {
        byOrphanProjectId.set(entry.name, mergeWorkspaceFallback(byOrphanProjectId.get(entry.name), fallback));
      }
    }
  }

  return { byWorkspaceRoot, byOrphanProjectId, migratedRoots, managedRoots };
}

async function lookupWorkspaceFallback(
  realRoot: string,
  index: LegacyElectronIndex,
): Promise<LegacyWorkspaceFallback | undefined> {
  const direct = index.byWorkspaceRoot.get(realRoot);
  if (direct) return direct;
  if (index.byOrphanProjectId.size === 0) return undefined;
  const localProjectId = await readLocalLoopbackProjectId(realRoot);
  return localProjectId ? index.byOrphanProjectId.get(localProjectId) : undefined;
}

/**
 * Finds `beta.5` workspace metadata (`name`, `startupDirectory`, `publication`) for a single project root by merging
 * `.ohmygame/settings.json` with any matching `moved-over.json` / `project.json` entry in Electron `userData/data`.
 */
export async function findLegacyProjectForWorkspace(
  workspaceRoot: string,
  legacyDataDirs: readonly string[] = defaultLegacyElectronDataDirs(),
): Promise<LegacyWorkspaceMetadata | undefined> {
  const realRoot = await resolveExistingDir(workspaceRoot);
  if (!realRoot) return undefined;
  const folderMeta = await readLegacyWorkspaceMetadata(realRoot);
  if (folderMeta?.publication && folderMeta.startupDirectory) return folderMeta;
  const index = await loadLegacyElectronIndex(legacyDataDirs);
  const fallback = await lookupWorkspaceFallback(realRoot, index);
  if (!folderMeta && !fallback) return undefined;
  const name = folderMeta?.name ?? fallback?.title;
  const startupDirectory = folderMeta?.startupDirectory ?? fallback?.startupDirectory;
  const publication = pickNewerPublication(folderMeta?.publication, fallback?.publication);
  if (!name && !startupDirectory && !publication) return undefined;
  return {
    ...(name ? { name } : {}),
    ...(startupDirectory ? { startupDirectory } : {}),
    ...(publication ? { publication } : {}),
  };
}

/**
 * Resolves `beta.5`'s optional `startupDirectory` (from `project.json` or `.ohmygame/settings.json`), or a standalone
 * prebuilt output folder (`dist/`, `build/`, `out/`) when neither root `index.html` nor `package.json` exists.
 */
export async function resolveStartupRoot(
  workspaceRoot: string,
  configuredStartupDir?: string,
  legacyDataDirs?: readonly string[],
): Promise<string> {
  const rootReal = await realpath(workspaceRoot).catch(() => undefined);
  if (!rootReal) return workspaceRoot;

  const startup =
    normalizeLegacyStartupDirectory(configuredStartupDir) ??
    (await findLegacyProjectForWorkspace(rootReal, legacyDataDirs))?.startupDirectory;
  if (startup) {
    const candidate = path.join(rootReal, ...startup.split("/"));
    const candidateReal = await realpath(candidate).catch(() => undefined);
    if (candidateReal && isInsidePath(rootReal, candidateReal)) {
      const info = await stat(candidateReal).catch(() => undefined);
      if (info?.isDirectory() && looksLikePlayableDir(candidateReal)) return candidateReal;
    }
  }

  if (!existsSync(path.join(rootReal, "index.html")) && !existsSync(path.join(rootReal, "package.json"))) {
    for (const rel of PREBUILT_OUTPUT_DIRS) {
      const candidate = path.join(rootReal, ...rel.split("/"));
      const indexInfo = await lstat(path.join(candidate, "index.html")).catch(() => undefined);
      if (!indexInfo?.isFile() || indexInfo.isSymbolicLink()) continue;
      const candidateReal = await realpath(candidate).catch(() => undefined);
      if (candidateReal && isInsidePath(rootReal, candidateReal)) return candidateReal;
    }
  }

  return workspaceRoot;
}

function parseStoredShareFile(
  raw: Record<string, unknown> | undefined,
  publisherId: string,
  cloudUrl: string,
): LegacyPublication | undefined {
  if (!raw || raw.version !== 1) return undefined;
  if (raw.publisherId !== publisherId) return undefined;
  if (typeof raw.cloud !== "string" || !matchesSharedCloudUrl(raw.cloud, cloudUrl)) return undefined;
  const gameId = optionalTrimmed(raw.gameId);
  const url = optionalTrimmed(raw.url);
  if (!gameId || !url) return undefined;
  const rawSharedAt = optionalTrimmed(raw.sharedAt);
  const publishedAt = rawSharedAt && Number.isFinite(Date.parse(rawSharedAt)) ? rawSharedAt : "";
  const title = optionalTrimmed(raw.title);
  const description = typeof raw.description === "string" ? raw.description.trim() : undefined;
  const name = optionalTrimmed(raw.name);
  return {
    gameId,
    publishedAt,
    pageUrl: url,
    ...(title ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(name ? { name } : {}),
  };
}

async function inspectWorkspaceFolder(
  realRoot: string,
  publisherId: string,
  cloudUrl: string,
  fallback?: LegacyWorkspaceFallback,
): Promise<LegacyDiscoveredProject | undefined> {
  const [shareObj, settings] = await Promise.all([
    readSafeJsonObject(realRoot, ".ohmygame/share.json"),
    readLegacyWorkspaceMetadata(realRoot),
  ]);
  const fromShare = parseStoredShareFile(shareObj, publisherId, cloudUrl);
  const mergedPub = fromShare ?? pickNewerPublication(settings?.publication, fallback?.publication);
  if (!mergedPub) return undefined;

  const title = mergedPub.title ?? settings?.name ?? fallback?.title;
  const startupDirectory = settings?.startupDirectory ?? fallback?.startupDirectory;
  return {
    root: realRoot,
    ...(startupDirectory ? { startupDirectory } : {}),
    publication: title && !mergedPub.title ? { ...mergedPub, title } : mergedPub,
  };
}

async function readCustomProjectLocation(dataDir: string): Promise<string | undefined> {
  const file = path.join(dataDir, "project-location.json");
  const info = await lstat(file).catch(() => undefined);
  if (!info || !info.isFile() || info.isSymbolicLink()) return undefined;
  try {
    const parsed = parseJson(await readFile(file, "utf8")) as Record<string, unknown> | undefined;
    const loc = optionalTrimmed(parsed?.location);
    if (!loc || !path.isAbsolute(loc)) return undefined;
    return await resolveExistingDir(loc);
  } catch {
    return undefined;
  }
}

/**
 * Discovers local `beta.5` / unregistered workspaces matching games owned by the signed-in account (`ownedGameIds`).
 * Priority order ensures active `beta.6` workspaces always win over dormant `beta.5` Electron backup copies:
 *   1. Registered `ProjectRegistry` folders missing `.ohmygame/share.json` (enriched with `moved-over.json` / `project.json`).
 *   2. 1-level child folders inside `projectsFolder` (`~/Games`), `beta.5` `project-location.json`, and `moved-over.json` / external `workspacePath` targets.
 *   3. Unmigrated `beta.5` Electron `userData/data/projects/<id>/workspace/` managed directories.
 * Security invariant: ONLY matches `gameId`s present in `ownedGameIds` (from authenticated `GET /v1/me/games`).
 */
export async function discoverLegacySharedProjects(options: {
  publisherId: string;
  cloudUrl: string;
  ownedGameIds: ReadonlySet<string>;
  alreadyMatchedGameIds: ReadonlySet<string>;
  registeredRoots: readonly string[];
  projectsFolder?: string;
  legacyDataDirs?: readonly string[];
}): Promise<Map<string, LegacyDiscoveredProject>> {
  const {
    publisherId,
    cloudUrl,
    ownedGameIds,
    alreadyMatchedGameIds,
    registeredRoots,
    projectsFolder,
    legacyDataDirs = defaultLegacyElectronDataDirs(),
  } = options;

  const discovered = new Map<string, { tier: number; item: LegacyDiscoveredProject }>();
  const neededCount = [...ownedGameIds].filter((id) => !alreadyMatchedGameIds.has(id)).length;
  if (neededCount === 0) return new Map();

  const electronIndex = await loadLegacyElectronIndex(legacyDataDirs);
  const inspectedRoots = new Set<string>();
  const consider = (tier: number, candidate: LegacyDiscoveredProject | undefined) => {
    if (!candidate) return;
    const { gameId } = candidate.publication;
    if (!ownedGameIds.has(gameId) || alreadyMatchedGameIds.has(gameId)) return;
    const existing = discovered.get(gameId);
    if (!existing) {
      discovered.set(gameId, { tier, item: candidate });
      return;
    }
    if (tier < existing.tier) {
      discovered.set(gameId, { tier, item: candidate });
      return;
    }
    if (tier === existing.tier) {
      const nextTime = candidate.publication.publishedAt ? Date.parse(candidate.publication.publishedAt) : -1;
      const prevTime = existing.item.publication.publishedAt ? Date.parse(existing.item.publication.publishedAt) : -1;
      if (nextTime > prevTime) discovered.set(gameId, { tier, item: candidate });
    }
  };

  const inspectOnce = async (tier: number, candidatePath: string) => {
    const real = await resolveExistingDir(candidatePath);
    if (!real || inspectedRoots.has(real)) return;
    inspectedRoots.add(real);
    const fallback = await lookupWorkspaceFallback(real, electronIndex);
    consider(tier, await inspectWorkspaceFolder(real, publisherId, cloudUrl, fallback));
  };

  // Tier 1: Registered roots in projects.json (including workspaces migrated by beta.5.15 while signed out).
  for (const root of registeredRoots) {
    await inspectOnce(1, root);
  }
  if (discovered.size >= neededCount) {
    return new Map([...discovered.entries()].map(([id, entry]) => [id, entry.item]));
  }

  // Tier 2: 1-level subdirectories of projects.folder (~/Games), beta.5 custom project-location.json, and moved-over / external workspaces.
  const customLocations = await Promise.all(legacyDataDirs.map((dir) => readCustomProjectLocation(dir)));
  const parentDirs = new Set<string>();
  for (const parent of [projectsFolder, ...customLocations]) {
    const realParent = await resolveExistingDir(parent);
    if (realParent) parentDirs.add(realParent);
  }
  for (const parent of parentDirs) {
    const children = await readdir(parent, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith(".") || child.name.toLowerCase() === "node_modules") continue;
      await inspectOnce(2, path.join(parent, child.name));
    }
  }
  for (const migratedRoot of electronIndex.migratedRoots) {
    await inspectOnce(2, migratedRoot);
  }
  if (discovered.size >= neededCount) {
    return new Map([...discovered.entries()].map(([id, entry]) => [id, entry.item]));
  }

  // Tier 3: Unmigrated beta.5 Electron userData/data/projects/<id>/workspace/ folders.
  for (const managedRoot of electronIndex.managedRoots) {
    await inspectOnce(3, managedRoot);
  }

  return new Map([...discovered.entries()].map(([id, entry]) => [id, entry.item]));
}
