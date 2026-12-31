// What a shared game is made of, by OhMyGame's rules: a static game shares its
// folder; a game with package.json shares what its build script puts in
// dist/, build/ or out/. Never tools, history or OhMyGame's own files. Packed
// as a zip, as the cloud's deployments take it.
import { killProcessTree, mergeEnv, onPath, refreshUserPath, runnable, spawnProgram, userPathRead } from "../core/process.ts";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createTerminalLineStream, sliceTail } from "../core/redact.ts";
import { isOsMetadata, isWithinPath, userHome } from "../core/relative.ts";
import { parseJson } from "../core/stored.ts";
import { crc32, createDeflateRaw } from "node:zlib";
import { EngineError } from "../core/errors.ts";
import { BUILD_FOLDERS } from "../project/contents.ts";
import { assertProjectOutput, chosenDesign, PROJECT_FILE } from "../project/paths.ts";
import { stripImageMetadata } from "./media.ts";

/** The cloud takes deployments up to this size. */
export const MAX_SHARE_BYTES = 100 * 1024 * 1024;
const MAX_ZIP32_BYTES = 0xfffffffe;
const CHUNK_BYTES = 64 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface PackageManagerResolution {
  manager: PackageManager;
  /** Directory where `<manager> install` runs (`root`, or an enclosing workspace root when declared). */
  installDir: string;
  /** Highest ancestor directory where hoisted `node_modules` may live (same as `root` for standalone games). */
  workspaceRoot: string;
}

/** Marker written before installing dependencies and removed after install succeeds so interrupted installs always recover. */
export const PENDING_INSTALL_MARKER = ".ohmygame-install-pending";

const PACKAGE_MANAGERS = new Set<string>(["npm", "pnpm", "yarn", "bun"]);
const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["pnpm-workspace.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];
const INSTALL_HINTS: Record<PackageManager, string> = {
  npm: "Install Node.js from nodejs.org, which comes with npm.",
  pnpm: "Install pnpm (pnpm.io/installation, or `corepack enable pnpm` / `npm install -g pnpm`).",
  yarn: "Install Yarn (yarnpkg.com/getting-started/install, or `corepack enable yarn` / `npm install -g yarn`).",
  bun: "Install Bun from bun.sh.",
};

export interface PackFile {
  /** Relative, with forward slashes. */
  path: string;
  bytes: number;
  /** Optional source file on disk; defaults to `path.join(folder, ...path.split("/"))`. */
  source?: string;
}

export interface GameContents {
  /** `files`: the game's folder as it is. `build`: the last build. `unbuilt`: a build script that hasn't run. */
  source: "files" | "build" | "unbuilt";
  /** The folder that shares; for `unbuilt`, the project. */
  folder: string;
  files: PackFile[];
  bytes: number;
  /** The build command, for games that have one. */
  build?: string;
  /** Built by a plugin (project/web.ts), which builds again only when the game changed. */
  plugin?: string;
}

interface PackageJson {
  packageManager?: unknown;
  workspaces?: unknown;
  scripts?: { build?: unknown };
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

async function readPackageJson(root: string): Promise<PackageJson | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(root, "package.json"), "utf8");
  } catch {
    return undefined;
  }
  try {
    return parseJson(text) as PackageJson;
  } catch {
    throw new EngineError("invalid_input", "package.json is not valid JSON.");
  }
}

async function readOptionalPackageJson(dir: string): Promise<PackageJson | undefined> {
  try {
    const parsed = parseJson(await readFile(path.join(dir, "package.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as PackageJson) : undefined;
  } catch {
    return undefined;
  }
}

function parsePackageManagerField(value: unknown): PackageManager | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const name = trimmed.split("@")[0]?.trim().toLowerCase();
  return name && PACKAGE_MANAGERS.has(name) ? (name as PackageManager) : undefined;
}

function lockfileManager(dir: string): PackageManager | undefined {
  for (const [file, manager] of LOCKFILES) {
    if (existsSync(path.join(dir, file))) return manager;
  }
  return undefined;
}

function hasWorkspacesField(json: PackageJson | undefined): boolean {
  if (!json?.workspaces) return false;
  if (Array.isArray(json.workspaces)) return json.workspaces.length > 0;
  if (typeof json.workspaces === "object") {
    const packages = (json.workspaces as { packages?: unknown }).packages;
    return Array.isArray(packages) && packages.length > 0;
  }
  return false;
}

function isWorkspaceRoot(dir: string, json: PackageJson | undefined): boolean {
  return existsSync(path.join(dir, "pnpm-workspace.yaml")) || hasWorkspacesField(json);
}

/**
 * Resolves the package manager, install directory, and workspace root for `root`:
 * honors `package.json`'s `packageManager` field ahead of lockfile sniffing, and walks up parent directories
 * (stopping at the enclosing workspace root, git root, or home directory) when the game lives in a nested package.
 */
export async function resolvePackageManager(root: string, rootJson?: PackageJson): Promise<PackageManagerResolution> {
  const start = path.resolve(root);
  const homeDir = path.resolve(userHome());
  const json = rootJson ?? (await readOptionalPackageJson(start));
  const declared = parsePackageManagerField(json?.packageManager);
  const localLock = lockfileManager(start);
  const localGit = existsSync(path.join(start, ".git"));
  const localWorkspace = isWorkspaceRoot(start, json);
  if (localLock || localGit || localWorkspace) {
    return { manager: declared ?? localLock ?? "npm", installDir: start, workspaceRoot: start };
  }
  let prev = start;
  for (let dir = path.dirname(start); dir !== prev; prev = dir, dir = path.dirname(dir)) {
    if (dir === homeDir) break;
    const dirJson = await readOptionalPackageJson(dir);
    const dirWorkspace = isWorkspaceRoot(dir, dirJson);
    const dirLock = lockfileManager(dir);
    const dirDeclared = parsePackageManagerField(dirJson?.packageManager);
    const dirGit = existsSync(path.join(dir, ".git"));
    if (dirWorkspace) {
      return { manager: declared ?? dirDeclared ?? dirLock ?? "npm", installDir: dir, workspaceRoot: dir };
    }
    if (dirLock || dirDeclared) {
      return { manager: declared ?? dirDeclared ?? dirLock ?? "npm", installDir: start, workspaceRoot: dir };
    }
    if (dirGit) break;
  }
  return { manager: declared ?? "npm", installDir: start, workspaceRoot: start };
}

function pendingMarkerPath(root: string): string {
  return path.join(root, ".ohmygame", PENDING_INSTALL_MARKER);
}

/** True when an earlier dependency install did not finish cleanly (ignoring symlinks outside the project). */
export function hasPendingInstall(root: string): boolean {
  try {
    const dir = path.join(root, ".ohmygame");
    const dirInfo = lstatSync(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return false;
    const markerInfo = lstatSync(pendingMarkerPath(root));
    return markerInfo.isFile() && !markerInfo.isSymbolicLink();
  } catch {
    return false;
  }
}

async function assertSafePendingMarker(root: string): Promise<string> {
  const rootReal = await realpath(root).catch(() => path.resolve(root));
  const dir = path.join(rootReal, ".ohmygame");
  const dirInfo = await lstat(dir).catch(() => undefined);
  if (dirInfo?.isSymbolicLink()) throw new EngineError("invalid_input", ".ohmygame is a symbolic link and can't be modified.");
  const target = path.join(dir, PENDING_INSTALL_MARKER);
  await assertProjectOutput(rootReal, target, `.ohmygame/${PENDING_INSTALL_MARKER}`);
  return target;
}

async function writePendingInstall(root: string): Promise<void> {
  const target = await assertSafePendingMarker(root);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "Dependency installation has not completed.\n");
}

async function clearPendingInstall(root: string): Promise<void> {
  const rootReal = await realpath(root).catch(() => path.resolve(root));
  const dir = path.join(rootReal, ".ohmygame");
  const dirInfo = await lstat(dir).catch(() => undefined);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return;
  const dirReal = await realpath(dir).catch(() => undefined);
  if (!dirReal || !isWithinPath(rootReal, dirReal)) return;
  const target = path.join(dirReal, PENDING_INSTALL_MARKER);
  const info = await lstat(target).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile()) return;
  await rm(target, { force: true });
}

function declaredDependencies(json: PackageJson): string[] {
  const names = new Set<string>();
  for (const field of [json.dependencies, json.devDependencies]) {
    if (!field || typeof field !== "object" || Array.isArray(field)) continue;
    for (const name of Object.keys(field)) names.add(name);
  }
  return [...names];
}

function packageSegments(name: string): string[] | undefined {
  const parts = name.split("/");
  if (parts.length === 1) {
    const [pkg] = parts;
    return pkg && !pkg.startsWith(".") && !pkg.includes("\\") ? [pkg] : undefined;
  }
  if (parts.length === 2) {
    const [scope, pkg] = parts;
    return scope?.startsWith("@") && scope.length > 1 && pkg && !pkg.startsWith(".") && !scope.includes("\\") && !pkg.includes("\\")
      ? [scope, pkg]
      : undefined;
  }
  return undefined;
}

function dependencyInstalled(root: string, workspaceRoot: string, name: string): boolean {
  const segments = packageSegments(name);
  if (!segments) return true;
  const top = path.resolve(workspaceRoot);
  let dir = path.resolve(root);
  while (true) {
    if (existsSync(path.join(dir, "node_modules", ...segments, "package.json"))) return true;
    if (dir === top) return false;
    const parent = path.dirname(dir);
    if (parent === dir || path.relative(top, parent).startsWith("..")) return false;
    dir = parent;
  }
}

/**
 * True when dependencies must be installed before building: either a previous install left a pending marker,
 * or any direct dependency declared in `dependencies` / `devDependencies` is missing from `node_modules`.
 */
export function needsDependencyInstall(root: string, json: PackageJson, resolved: PackageManagerResolution): boolean {
  if (hasPendingInstall(root)) return true;
  const deps = declaredDependencies(json);
  if (deps.length === 0) return false;
  if (resolved.manager === "yarn" && (existsSync(path.join(resolved.installDir, ".pnp.cjs")) || existsSync(path.join(resolved.installDir, ".pnp.mjs")))) {
    return false;
  }
  return deps.some((name) => !dependencyInstalled(root, resolved.workspaceRoot, name));
}

function missingPackageManagerError(command: PackageManager): EngineError {
  return new EngineError("unavailable", `This game uses ${command}, which isn't on this computer. ${INSTALL_HINTS[command]}`);
}

async function resolvePackageManagerExecutable(command: PackageManager): Promise<string> {
  await userPathRead();
  let found = onPath(command, process.env, { accept: runnable });
  if (!found) {
    await refreshUserPath();
    found = onPath(command, process.env, { accept: runnable });
  }
  if (!found) throw missingPackageManagerError(command);
  return found;
}

async function readBuildPackage(root: string): Promise<PackageJson | undefined> {
  const json = await readPackageJson(root);
  if (!json) return undefined;
  const build = json.scripts?.build;
  if (typeof build !== "string" || !build.trim()) {
    throw new EngineError("invalid_input", "This game has a package.json without a build script, so there is nothing to share. Add scripts.build, or remove package.json to share the folder as it is.");
  }
  return json;
}

async function buildScript(root: string): Promise<string | undefined> {
  const json = await readBuildPackage(root);
  if (!json) return undefined;
  const { manager } = await resolvePackageManager(root, json);
  return `${manager} run build`;
}

/** What sharing `root` would upload, without building: the last build for games with a build script or a plugin's build. */
export async function gameContents(root: string, web?: { folder: string; command: string; plugin: string }): Promise<GameContents> {
  if (web) {
    const built = existsSync(path.join(web.folder, "index.html"));
    return built ? { source: "build", folder: web.folder, build: web.command, plugin: web.plugin, ...(await sized(web.folder, false)) } : { source: "unbuilt", folder: web.folder, build: web.command, plugin: web.plugin, files: [], bytes: 0 };
  }
  const build = await buildScript(root);
  if (build) {
    for (const folder of BUILD_FOLDERS) {
      const candidate = path.join(root, folder);
      if (existsSync(path.join(candidate, "index.html"))) return { source: "build", folder: candidate, build, ...(await sized(candidate, false)) };
    }
    return { source: "unbuilt", folder: root, build, files: [], bytes: 0 };
  }
  if (!existsSync(path.join(root, "index.html"))) throw new EngineError("invalid_input", "This game has no index.html, so there is nothing to share yet.");
  const design = await chosenDesign(root);
  return { source: "files", folder: root, ...(await sized(root, true, design)) };
}

async function sized(folder: string, projectRoot: boolean, design?: string): Promise<{ files: PackFile[]; bytes: number }> {
  const files = await filesIn(folder, "", projectRoot, design);
  return { files, bytes: files.reduce((total, file) => total + file.bytes, 0) };
}

/** Files that share from `folder`: no dotfiles (.git, .ohmygame, …), node_modules or symlinks; at the project's root, not ohmygame.json, root Markdown files, docs/, or the project's main design document. */
async function filesIn(folder: string, relative: string, projectRoot: boolean, design?: string): Promise<PackFile[]> {
  const files: PackFile[] = [];
  const names = (await readdir(path.join(folder, relative))).sort();
  const designLower = design?.toLowerCase();
  for (const name of names) {
    const lower = name.toLowerCase();
    if (name.startsWith(".") || lower === "node_modules" || isOsMetadata(name)) continue;
    if (projectRoot && !relative && (lower === PROJECT_FILE || lower.endsWith(".md") || lower.endsWith(".markdown"))) continue;
    const child = relative ? `${relative}/${name}` : name;
    if (projectRoot && designLower && child.toLowerCase() === designLower) continue;
    const info = await lstat(path.join(folder, child));
    if (info.isDirectory()) {
      if (projectRoot && !relative && lower === "docs") continue;
      files.push(...(await filesIn(folder, child, projectRoot, design)));
    } else if (info.isFile()) files.push({ path: child, bytes: info.size });
  }
  return files;
}

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const BUILD_TIMEOUT_MS = 5 * 60_000;
const PROGRESS_INTERVAL_MS = 15_000;
const QUIET_NOTICE_MS = 30_000;

// Serialize dependency installs per canonical installDir so sibling games in one workspace never race `<manager> install`.
const installLocks = new Map<string, Promise<void>>();

async function withInstallLock(installDir: string, signal: AbortSignal, run: () => Promise<void>): Promise<void> {
  const key = await realpath(installDir).catch(() => path.resolve(installDir));
  while (true) {
    const existing = installLocks.get(key);
    if (!existing) break;
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new EngineError("cancelled", "Cancelled."));
      const onAbort = () => reject(new EngineError("cancelled", "Cancelled."));
      signal.addEventListener("abort", onAbort, { once: true });
      existing.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      );
    });
  }
  if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
  const work = run().finally(() => {
    if (installLocks.get(key) === work) installLocks.delete(key);
  });
  installLocks.set(key, work);
  await work;
}

/** True when building `root` currently requires running a dependency install first. */
export async function needsBuildInstall(root: string): Promise<boolean> {
  if (hasPendingInstall(root)) return true;
  const json = await readBuildPackage(root).catch(() => undefined);
  if (!json) return false;
  const resolved = await resolvePackageManager(root, json);
  return needsDependencyInstall(root, json, resolved);
}

/** Runs the game's build script; its last lines of errors when it fails. With `install`, installs its dependencies first when they aren't. */
export async function buildGame(
  root: string,
  signal: AbortSignal,
  options: { install?: boolean; progress?: (message: string) => void; installTimeoutMs?: number; buildTimeoutMs?: number } = {},
): Promise<void> {
  const json = await readBuildPackage(root);
  if (!json) return;
  const resolved = await resolvePackageManager(root, json);
  const { manager, installDir } = resolved;
  const build = `${manager} run build`;
  const pending = hasPendingInstall(root);
  const needsInstall = pending || needsDependencyInstall(root, json, resolved);
  if (needsInstall && !options.install) {
    throw new EngineError(
      "invalid_input",
      pending
        ? "An earlier dependency install didn't finish cleanly, so the game can't be built yet."
        : "The game's dependencies aren't installed, so it can't be built.",
      { next: pending ? "omg preview" : `${manager} install` },
    );
  }
  if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
  const executable = await resolvePackageManagerExecutable(manager);
  if (needsInstall) {
    await withInstallLock(installDir, signal, async () => {
      const stillPending = hasPendingInstall(root);
      if (!stillPending && !needsDependencyInstall(root, json, resolved)) return;
      const sharedWorkspace = path.resolve(installDir) !== path.resolve(root) || isWorkspaceRoot(installDir, json);
      options.progress?.(`Installing: ${manager} install`);
      await writePendingInstall(root);
      if (stillPending && !sharedWorkspace) {
        // Recover cleanly from an interrupted earlier install for a standalone game, without ever touching shared workspace dependencies.
        await rm(path.join(installDir, "node_modules"), { recursive: true, force: true });
      }
      await runIn(installDir, manager, executable, ["install"], signal, {
        label: `Installing: ${manager} install`,
        progress: options.progress,
        timeoutMs: options.installTimeoutMs ?? INSTALL_TIMEOUT_MS,
      });
      await clearPendingInstall(root);
    });
  }
  options.progress?.(`Building: ${build}`);
  await runIn(root, manager, executable, ["run", "build"], signal, {
    label: `Building: ${build}`,
    progress: options.progress,
    timeoutMs: options.buildTimeoutMs ?? BUILD_TIMEOUT_MS,
  });
}

const MAX_KEPT_BUILD_LINES = 64;
const MAX_PENDING_BUILD_CHARS = 64_000;
const MAX_BUILD_ERROR_CHARS = 4_000;

/**
 * Buffers package-manager stdout/stderr by stream using the shared terminal line stream, preserving cross-stream
 * chronology when unterminated lines flush at exit and collapsing blank spinner floods.
 */
export function createBuildOutputBuffer() {
  let seq = 0;
  const entries: Array<{ seq: number; text: string }> = [];

  const record = (text: string, lineSeq: number) => {
    // Collapse consecutive blank lines (e.g. carriage-return spinner clears) so they cannot evict real error lines.
    if (!text.trim()) {
      if (!entries.length || !entries[entries.length - 1]!.text) return;
      entries.push({ seq: lineSeq, text: "" });
    } else {
      entries.push({ seq: lineSeq, text });
    }
    if (entries.length > MAX_KEPT_BUILD_LINES) entries.shift();
  };

  const makeStream = () =>
    createTerminalLineStream({
      maxLineChars: MAX_BUILD_ERROR_CHARS,
      maxPendingChars: MAX_PENDING_BUILD_CHARS,
      onLine: record,
    });
  const streams = { stdout: makeStream(), stderr: makeStream() };

  return {
    push(stream: "stdout" | "stderr", chunk: Buffer): void {
      streams[stream].push(chunk, ++seq);
    },
    format(maxLines: number): string {
      const flushed: Array<{ seq: number; text: string }> = [];
      for (const stream of ["stdout", "stderr"] as const) {
        streams[stream].flush((text, lineSeq) => {
          if (text.trim()) flushed.push({ seq: lineSeq, text });
        });
      }
      if (flushed.length) {
        entries.push(...flushed);
        entries.sort((a, b) => a.seq - b.seq);
        if (entries.length > MAX_KEPT_BUILD_LINES) entries.splice(0, entries.length - MAX_KEPT_BUILD_LINES);
      }
      const trimmed = entries
        .map((entry) => entry.text)
        .join("\n")
        .trim();
      if (!trimmed) return "";
      return sliceTail(trimmed.split("\n").slice(-maxLines).join("\n"), MAX_BUILD_ERROR_CHARS);
    },
  };
}

/** Non-interactive, color-disabled environment for package-manager installs and builds (case-deduplicated on Windows). */
export function buildEnv(base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return mergeEnv(base, { BROWSER: "none", CI: "1", NO_COLOR: "1", FORCE_COLOR: undefined, CLICOLOR_FORCE: undefined }, { platform });
}

async function runIn(
  root: string,
  command: PackageManager,
  executable: string,
  args: string[],
  signal: AbortSignal,
  options: { label?: string; progress?: (message: string) => void; timeoutMs?: number } = {},
): Promise<void> {
  const shown = [command, ...args].join(" ");
  if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
  // A cancel stops the build with everything it started (on POSIX its process group), not only npm's wrapper, and is
  // reported once the build has ended, so it can't write into a build started again.
  const child = spawnProgram(executable, args, { cwd: root, env: buildEnv(), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
  let timedOut = false;
  let killing: Promise<void> | undefined;
  const stop = () => {
    killing ??= killProcessTree(child, { graceMs: 500 });
  };
  signal.addEventListener("abort", stop, { once: true });
  const output = createBuildOutputBuffer();
  const startedAt = Date.now();
  let lastOutputAt = startedAt;
  const take = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
    if (chunk.length > 0) lastOutputAt = Date.now();
    output.push(stream, chunk);
  };
  child.stdout!.on("data", take("stdout"));
  child.stderr!.on("data", take("stderr"));
  const timeoutMs = options.timeoutMs ?? BUILD_TIMEOUT_MS;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs)
    : undefined;
  timer?.unref?.();
  const heartbeat = options.progress && options.label
    ? setInterval(() => {
        const now = Date.now();
        const elapsed = Math.round((now - startedAt) / 1000);
        const quiet = now - lastOutputAt >= QUIET_NOTICE_MS;
        options.progress?.(`${options.label} (${elapsed}s${quiet ? ", no recent output" : ""})`);
      }, PROGRESS_INTERVAL_MS)
    : undefined;
  heartbeat?.unref?.();
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", (cause: NodeJS.ErrnoException) =>
      reject(
        signal.aborted
          ? new EngineError("cancelled", "Cancelled.")
          : cause.code === "ENOENT"
            ? missingPackageManagerError(command)
            : new EngineError("failed", `Couldn't run ${shown}: ${cause.message}`),
      ),
    );
    child.once("close", resolve);
  }).finally(() => {
    if (timer) clearTimeout(timer);
    if (heartbeat) clearInterval(heartbeat);
    signal.removeEventListener("abort", stop);
  });
  if (killing) await killing;
  if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
  if (timedOut) {
    const tail = output.format(10);
    throw new EngineError(
      "failed",
      `${shown} timed out after ${Math.round(timeoutMs / 1000)}s in ${root}.${tail ? `\n${tail}` : ""}`,
      { next: `check network/proxy settings or run \`${shown}\` in a terminal` },
    );
  }
  if (code !== 0) {
    const tail = output.format(20);
    throw new EngineError("failed", tail ? `${shown} failed:\n${tail}` : `${shown} failed.`);
  }
}

/** Where the game's build script put the game: the first of dist/, build/, out/ with an index.html; undefined without a build script. */
export async function builtFolder(root: string): Promise<{ folder: string; build: string } | undefined> {
  const build = await buildScript(root).catch(() => undefined);
  if (!build) return undefined;
  const found = BUILD_FOLDERS.map((folder) => path.join(root, folder)).find((folder) => existsSync(path.join(folder, "index.html")));
  return { folder: found ?? path.join(root, BUILD_FOLDERS[0]!), build };
}

// Formats that are compressed already: stored, not deflated again.
const STORED = new Set([".avif", ".gif", ".jpeg", ".jpg", ".png", ".webp", ".m4a", ".mp3", ".ogg", ".mp4", ".mov", ".webm", ".woff2", ".zip", ".glb", ".wasm"]);
const STRIPPABLE_IMAGES = new Set([".jpg", ".jpeg", ".png", ".webp"]);

export interface WriteZipOptions {
  maxBytes?: number;
  replaced?: Record<string, Buffer>;
  purpose?: string;
  stripImages?: boolean;
  hash?: boolean;
  signal?: AbortSignal;
}

function canonicalArchivePath(archivePath: string): string {
  const normalized = archivePath.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  return normalized.normalize("NFC").toLowerCase().normalize("NFC");
}

function collisionError(first: string, second: string, purpose: string): EngineError {
  if (first === second) {
    return new EngineError("invalid_input", `Cannot pack for ${purpose}: duplicate archive path "${first}".`);
  }
  const firstNorm = first.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^\.\//, "");
  const secondNorm = second.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^\.\//, "");
  if (firstNorm.normalize("NFC") === secondNorm.normalize("NFC")) {
    return new EngineError(
      "invalid_input",
      `Cannot pack for ${purpose}: "${first}" and "${second}" collide after Unicode normalization (NFC/NFD) on macOS/Windows. Rename one of them before packing.`,
    );
  }
  return new EngineError(
    "invalid_input",
    `Cannot pack for ${purpose}: "${first}" and "${second}" collide on case-insensitive file systems (macOS/Windows). Rename one of them before packing.`,
  );
}

/**
 * Validates that no two archive entries collide across case-insensitive (Windows/macOS) or Unicode NFC/NFD
 * (macOS APFS/HFS+) file systems, including file-vs-directory prefix conflicts.
 */
export function validateArchivePaths(files: readonly PackFile[], purpose = "sharing"): void {
  const seenFiles = new Map<string, string>();
  const seenDirs = new Map<string, string>();
  for (const file of files) {
    const key = canonicalArchivePath(file.path);
    const existingFile = seenFiles.get(key);
    if (existingFile !== undefined) throw collisionError(existingFile, file.path, purpose);
    const existingDir = seenDirs.get(key);
    if (existingDir !== undefined) throw collisionError(existingDir, file.path, purpose);
    const parts = key.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const dirKey = parts.slice(0, depth).join("/");
      const conflictingFile = seenFiles.get(dirKey);
      if (conflictingFile !== undefined) throw collisionError(conflictingFile, file.path, purpose);
      if (!seenDirs.has(dirKey)) seenDirs.set(dirKey, file.path);
    }
    seenFiles.set(key, file.path);
  }
}

/** Writes `files` from `folder` as a deterministic zip at `out`, streaming without buffering whole files in RAM. With `stripImages`, strips image metadata from the packed copies only; with `hash`, stream-hashes the finalized archive. */
export function writeZip(
  folder: string,
  files: PackFile[],
  out: string,
  options: WriteZipOptions & { hash: true },
): Promise<{ bytes: number; sha256: string }>;
export function writeZip(
  folder: string,
  files: PackFile[],
  out: string,
  options?: WriteZipOptions,
): Promise<{ bytes: number; sha256?: string }>;
export async function writeZip(
  folder: string,
  files: PackFile[],
  out: string,
  options: WriteZipOptions = {},
): Promise<{ bytes: number; sha256?: string }> {
  const {
    maxBytes = MAX_SHARE_BYTES,
    replaced = {},
    purpose = "sharing",
    stripImages = false,
    hash = false,
    signal,
  } = options;
  if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
  if (files.length >= 0xffff) throw new EngineError("invalid_input", `The game has ${files.length} files, more than ${purpose} takes (65,534).`);
  validateArchivePaths(files, purpose);
  const handle = await open(out, "wx", 0o600);
  let closed = false;
  const closeHandle = async () => {
    if (closed) return;
    closed = true;
    await handle.close();
  };
  let offset = 0;
  const writeAll = async (buffer: Buffer, position: number) => {
    let written = 0;
    while (written < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, written, buffer.length - written, position + written);
      written += bytesWritten;
    }
  };
  const append = async (buffer: Buffer) => {
    const next = offset + buffer.length;
    if (next > maxBytes) throw new EngineError("invalid_input", `The game is larger than ${maxBytes / 1024 / 1024} MB packed, more than ${purpose} takes.`);
    if (next > MAX_ZIP32_BYTES) throw new EngineError("invalid_input", "The archive is larger than 4 GB, more than a standard ZIP takes.");
    await writeAll(buffer, offset);
    offset = next;
  };
  const central: Buffer[] = [];
  // 1980-01-01 00:00 in DOS time.
  const time = 0;
  const date = (0 << 9) | (1 << 5) | 1;
  try {
    for (const file of files) {
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      const ext = path.extname(file.path).toLowerCase();
      const store = STORED.has(ext);
      const name = Buffer.from(file.path, "utf8");
      if (name.length > 0xffff) throw new EngineError("invalid_input", `Path is too long for a ZIP entry: ${file.path}`);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4); // version needed
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(store ? 0 : 8, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      // Bytes 14..25 (CRC-32, compressed size, uncompressed size) are patched in place after streaming.
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      const at = offset;
      await append(local);
      await append(name);

      let checksum = 0;
      let rawBytes = 0;
      let packedBytes = 0;
      const sourcePath = file.source ?? path.join(folder, ...file.path.split("/"));
      let override = replaced[file.path];
      if (stripImages && STRIPPABLE_IMAGES.has(ext)) {
        const raw = override ?? (await readFile(sourcePath));
        const stripped = stripImageMetadata(raw, ext);
        override = stripped === raw ? raw : Buffer.from(stripped.buffer, stripped.byteOffset, stripped.byteLength);
      }
      const source =
        override !== undefined
          ? Readable.from(override.length ? [override] : [], { objectMode: false })
          : createReadStream(sourcePath, { highWaterMark: CHUNK_BYTES });
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          checksum = crc32(chunk, checksum);
          rawBytes += chunk.length;
          if (rawBytes > MAX_ZIP32_BYTES) return done(new EngineError("invalid_input", `${file.path} is larger than 4 GB, more than a standard ZIP takes.`));
          done(null, chunk);
        },
      });
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          packedBytes += chunk.length;
          if (packedBytes > MAX_ZIP32_BYTES) return done(new EngineError("invalid_input", `${file.path} is larger than 4 GB, more than a standard ZIP takes.`));
          append(chunk).then(() => done(), done);
        },
      });
      try {
        await (store
          ? pipeline(source, meter, sink, ...(signal ? [{ signal }] : []))
          : pipeline(source, meter, createDeflateRaw({ level: 6 }), sink, ...(signal ? [{ signal }] : [])));
      } catch (cause) {
        if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
        throw cause;
      }

      const crcUnsigned = checksum >>> 0;
      const patch = Buffer.allocUnsafe(12);
      patch.writeUInt32LE(crcUnsigned, 0);
      patch.writeUInt32LE(packedBytes >>> 0, 4);
      patch.writeUInt32LE(rawBytes >>> 0, 8);
      await writeAll(patch, at + 14);

      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
      entry.writeUInt16LE(20, 6);
      entry.writeUInt16LE(0x0800, 8);
      entry.writeUInt16LE(store ? 0 : 8, 10);
      entry.writeUInt16LE(time, 12);
      entry.writeUInt16LE(date, 14);
      entry.writeUInt32LE(crcUnsigned, 16);
      entry.writeUInt32LE(packedBytes >>> 0, 20);
      entry.writeUInt32LE(rawBytes >>> 0, 24);
      entry.writeUInt16LE(name.length, 28);
      entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // a regular file, rw-r--r--
      entry.writeUInt32LE(at >>> 0, 42);
      central.push(entry, name);
    }
    const start = offset;
    for (const part of central) await append(part);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE((offset - start) >>> 0, 12);
    end.writeUInt32LE(start >>> 0, 16);
    await append(end);
    await closeHandle();

    if (!hash) return { bytes: offset };

    // Stream-hash the finalized file (with patched local headers) without buffering in RAM.
    const digest = createHash("sha256");
    const hasher = new Writable({
      write(chunk: Buffer, _encoding, done) {
        digest.update(chunk);
        done();
      },
    });
    try {
      await pipeline(createReadStream(out, { highWaterMark: HASH_CHUNK_BYTES }), hasher, ...(signal ? [{ signal }] : []));
    } catch (cause) {
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      throw cause;
    }
    return { bytes: offset, sha256: digest.digest("hex") };
  } catch (cause) {
    await closeHandle().catch(() => {});
    await rm(out, { force: true }).catch(() => {});
    throw cause;
  }
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Formats a byte count (`512 B`, `1.0 KB`, `1.5 MB`, `2.0 GB`), rolling up before rounding reaches `1024`. */
export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (Math.round(safe) < 1024) return `${Math.round(safe)} B`;
  let value = safe / 1024;
  let unit = 1;
  while (unit < BYTE_UNITS.length - 1 && Number(value.toFixed(1)) >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}
