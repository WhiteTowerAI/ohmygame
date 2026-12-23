// compat: since 0.0.0-beta.6.3, remove from 0.0.0-beta.8 and 2027-03-01. Bridges pre-redesign (beta.5) project metadata, covers, startupDirectory, and Electron userData workspaces so degraded deployments can self-heal.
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

const LEGACY_COVER_CANDIDATES = [
  ".ohmygame/cover.webp",
  ".ohmygame/cover-frozen.webp",
  ".ohmygame/local/cover-auto.webp",
] as const;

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
 * Resolves `beta.5`'s optional `startupDirectory` (from `project.json` or `.ohmygame/settings.json`) to a verified
 * subdirectory inside `workspaceRoot`, falling back to `workspaceRoot` when unset, invalid, or no longer playable.
 */
export async function resolveStartupRoot(workspaceRoot: string, configuredStartupDir?: string): Promise<string> {
  const startup =
    normalizeLegacyStartupDirectory(configuredStartupDir) ?? (await readLegacyWorkspaceMetadata(workspaceRoot))?.startupDirectory;
  if (!startup) return workspaceRoot;
  const rootReal = await realpath(workspaceRoot).catch(() => undefined);
  if (!rootReal) return workspaceRoot;
  const candidate = path.join(rootReal, ...startup.split("/"));
  const candidateReal = await realpath(candidate).catch(() => undefined);
  if (!candidateReal || !isInsidePath(rootReal, candidateReal)) return workspaceRoot;
  const info = await stat(candidateReal).catch(() => undefined);
  if (!info?.isDirectory() || !looksLikePlayableDir(candidateReal)) return workspaceRoot;
  return candidateReal;
}

/** Default OS-specific Electron `userData` folders used by `OhMyGame` `v0.0.0-beta.5.x` (`productName: OhMyGame`). */
export function defaultLegacyElectronDataDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = userHome(),
): string[] {
  const raw: string[] = [];
  if (platform === "darwin") {
    raw.push(path.join(homedir, "Library", "Application Support", "OhMyGame"));
  } else if (platform === "win32") {
    if (env.APPDATA?.trim()) raw.push(path.join(env.APPDATA.trim(), "OhMyGame"));
    raw.push(path.join(homedir, "AppData", "Roaming", "OhMyGame"));
  } else {
    if (env.XDG_CONFIG_HOME?.trim()) raw.push(path.join(env.XDG_CONFIG_HOME.trim(), "OhMyGame"));
    raw.push(path.join(homedir, ".config", "OhMyGame"));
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

function pickNewerPublication(a: LegacyPublication | undefined, b: LegacyPublication | undefined): LegacyPublication | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a.gameId !== b.gameId) return a;
  const timeA = a.publishedAt ? Date.parse(a.publishedAt) : -1;
  const timeB = b.publishedAt ? Date.parse(b.publishedAt) : -1;
  return timeB > timeA ? b : a;
}

async function inspectWorkspaceFolder(
  workspaceRoot: string,
  publisherId: string,
  cloudUrl: string,
  fallback?: { publication?: LegacyPublication; startupDirectory?: string; title?: string },
): Promise<LegacyDiscoveredProject | undefined> {
  const realRoot = await realpath(workspaceRoot).catch(() => undefined);
  if (!realRoot) return undefined;
  const info = await stat(realRoot).catch(() => undefined);
  if (!info?.isDirectory()) return undefined;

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
    const dirInfo = await stat(loc).catch(() => undefined);
    return dirInfo?.isDirectory() ? await realpath(loc).catch(() => path.resolve(loc)) : undefined;
  } catch {
    return undefined;
  }
}

async function inspectElectronProjectsDir(
  dataDir: string,
  publisherId: string,
  cloudUrl: string,
): Promise<LegacyDiscoveredProject[]> {
  const projectsDir = path.join(dataDir, "projects");
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  const results: LegacyDiscoveredProject[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const projectDir = path.join(projectsDir, entry.name);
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
    const configuredWorkspace = optionalTrimmed(rawProject?.workspacePath);
    const workspaceRoot = configuredWorkspace ? path.resolve(projectDir, configuredWorkspace) : path.join(projectDir, "workspace");
    const nestedSettings =
      rawProject?.settings && typeof rawProject.settings === "object" && !Array.isArray(rawProject.settings)
        ? (rawProject.settings as Record<string, unknown>)
        : undefined;
    const fallbackPub =
      parseLegacyPublication(rawProject?.publication) ?? parseLegacyPublication(nestedSettings?.publication);
    const fallbackStartup =
      normalizeLegacyStartupDirectory(nestedSettings?.startupDirectory) ??
      normalizeLegacyStartupDirectory(rawProject?.startupDirectory);
    const fallbackTitle = optionalTrimmed(rawProject?.name) ?? optionalTrimmed(nestedSettings?.name);
    const inspected = await inspectWorkspaceFolder(workspaceRoot, publisherId, cloudUrl, {
      publication: fallbackPub,
      startupDirectory: fallbackStartup,
      title: fallbackTitle,
    });
    if (inspected) results.push(inspected);
  }
  return results;
}

/**
 * Discovers local `beta.5` / unregistered workspaces matching games owned by the signed-in account (`ownedGameIds`).
 * Priority order ensures active `beta.6` workspaces always win over dormant `beta.5` Electron backup copies:
 *   1. Registered `ProjectRegistry` folders missing `.ohmygame/share.json` (e.g. migrated while signed out).
 *   2. 1-level child folders inside `projectsFolder` (`~/Games`) and `beta.5` `project-location.json`.
 *   3. `beta.5` Electron `userData/projects/<id>/project.json` + `workspace/`.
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

  const seenRoots = new Set<string>();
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

  // Tier 1: Registered roots in projects.json (e.g. migrated while signed out so share.json wasn't written, or missing ohmygame.json).
  for (const root of registeredRoots) {
    const real = await realpath(root).catch(() => undefined);
    if (!real || seenRoots.has(real)) continue;
    seenRoots.add(real);
    consider(1, await inspectWorkspaceFolder(real, publisherId, cloudUrl));
  }
  if (discovered.size >= neededCount) {
    return new Map([...discovered.entries()].map(([id, entry]) => [id, entry.item]));
  }

  // Tier 2: 1-level subdirectories of projects.folder (~/Games) and beta.5 custom project-location.json.
  const customLocations = await Promise.all(legacyDataDirs.map((dir) => readCustomProjectLocation(dir)));
  const parentDirs = new Set<string>();
  for (const parent of [projectsFolder, ...customLocations]) {
    if (!parent) continue;
    const realParent = await realpath(parent).catch(() => undefined);
    if (realParent) parentDirs.add(realParent);
  }
  for (const parent of parentDirs) {
    const children = await readdir(parent, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith(".") || child.name.toLowerCase() === "node_modules") continue;
      const childPath = path.join(parent, child.name);
      const realChild = await realpath(childPath).catch(() => undefined);
      if (!realChild || seenRoots.has(realChild)) continue;
      seenRoots.add(realChild);
      consider(2, await inspectWorkspaceFolder(realChild, publisherId, cloudUrl));
    }
  }
  if (discovered.size >= neededCount) {
    return new Map([...discovered.entries()].map(([id, entry]) => [id, entry.item]));
  }

  // Tier 3: Unmigrated beta.5 Electron userData/projects/<id>/project.json + workspace/.
  for (const dataDir of legacyDataDirs) {
    const items = await inspectElectronProjectsDir(dataDir, publisherId, cloudUrl);
    for (const item of items) {
      if (seenRoots.has(item.root)) continue;
      seenRoots.add(item.root);
      consider(3, item);
    }
  }

  return new Map([...discovered.entries()].map(([id, entry]) => [id, entry.item]));
}
