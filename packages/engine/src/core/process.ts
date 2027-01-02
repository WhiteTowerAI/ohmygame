// Finding and starting the programs the engine runs (agents, plugins' programs, npm). On Windows a program is
// `name` plus one of PATHEXT's extensions, and a `.cmd` or `.bat` (what npm installs) only starts through cmd.exe with
// its arguments quoted for it, which cross-spawn does; elsewhere both are the plain thing.
import { randomBytes } from "node:crypto";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import crossSpawn from "cross-spawn";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { EngineError } from "./errors.ts";

/** Windows' own tar (10 1803 and later) and macOS's Apple bsdtar: avoids Git for Windows tar (`C:` as remote host) and Homebrew GNU tar rejecting BSD flags. */
export const TAR =
  process.platform === "win32"
    ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : process.platform === "darwin"
      ? "/usr/bin/tar"
      : "tar";
const POWERSHELL = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
const REG = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe") : "reg.exe";
const WINDOWS_MSIX_PACKAGES_KEY = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
const WINDOWS_PROGRAM_EXTENSIONS = ".COM;.EXE;.BAT;.CMD";
const WINDOWS_PATH_TTL_MS = 15_000;
const WINDOWS_PATH_RETRY_MS = 2_000;
const POSIX_PATH_TTL_MS = 5 * 60_000;
const POSIX_PATH_RETRY_MS = 15_000;
const SHELL_PROBE_TIMEOUT_MS = 8_000;
const SHELL_FALLBACK_TIMEOUT_MS = 3_000;
const SHELL_PROBE_MAX_BYTES = 256 * 1024;
const POSIX_LOGIN_SHELLS = new Set(["zsh", "bash", "sh", "dash", "ksh", "ash"]);
const SYSTEM_POSIX_PATHS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/usr/local/sbin"]);
const execFileAsync = promisify(execFile);
let cachedUserPath: string[] = [];
let cachedCodexStoreDirs: string[] = [];
let cachedWindowsDrives: string[] = [];
let cachedWindowsAppPaths = new Map<string, string>();
let userPathReadAt = -Infinity;
let userPathNextAt = -Infinity;
let userPathRefresh: Promise<void> | undefined;
let pathProbeGeneration = 0;
const activePathProbes = new Set<(force?: boolean) => void>();
const detachedChildren = new WeakSet<ChildProcess>();

/** Terminates any in-flight OS PATH probes so engine shutdown never leaves children behind or stalls the next start. */
export function stopUserPathProbes(): void {
  pathProbeGeneration++;
  userPathRefresh = undefined;
  for (const stop of activePathProbes) stop(true);
}

const posixRawEntries = (value: string | undefined): string[] => (value ? value.split(":") : []);

const isBarePosixPath = (value: string | undefined): boolean => {
  const entries = posixRawEntries(value);
  return !entries.length || entries.every((folder) => SYSTEM_POSIX_PATHS.has(folder));
};

/** Reads `name` from `env`, matching case-insensitively on Windows where plain env copies may hold `Path` or `LocalAppData`. */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) if (key.toLowerCase() === lower) return value;
  return undefined;
}

export interface MergeEnvOptions {
  platform?: NodeJS.Platform;
  /** Optional predicate returning true for base keys that must be omitted. */
  omit?: (key: string, upper: string) => boolean;
}

/** Merges `overrides` onto `base`, deduplicating keys case-insensitively on Windows. */
export function mergeEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides: Record<string, string | undefined> = {},
  options: MergeEnvOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const omit = options.omit;
  const env: NodeJS.ProcessEnv = Object.create(null);
  if (platform !== "win32") {
    for (const [key, value] of Object.entries(base)) {
      if (value !== undefined && !omit?.(key, key.toUpperCase())) env[key] = value;
    }
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  }
  const seen = new Map<string, string>();
  const put = (key: string, value: string | undefined) => {
    const upper = key.toUpperCase();
    const previous = seen.get(upper);
    if (previous !== undefined && previous !== key) delete env[previous];
    if (value === undefined) {
      delete env[key];
      seen.delete(upper);
      return;
    }
    seen.set(upper, key);
    env[key] = value;
  };
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !omit?.(key, key.toUpperCase())) put(key, value);
  }
  for (const [key, value] of Object.entries(overrides)) put(key, value);
  return env;
}

/** Windows PATH entries sometimes carry quotes. POSIX entries are literal folder names. */
function pathEntries(value: string | undefined, platform: NodeJS.Platform): string[] {
  const entries = (value ?? "").split(platform === "win32" ? ";" : ":");
  return (platform === "win32" ? entries.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1")) : entries).filter(Boolean);
}

export function parseWindowsPath(output: string): string[] {
  const seen = new Set<string>();
  return output.split(/[\r\n]+/).flatMap((line) =>
    pathEntries(line, "win32").filter((folder) => {
      const key = folder.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
}

/** Extracts deduplicated PATH entries printed between two unique sentinel markers by a POSIX login shell. */
export function parseShellPath(output: string, marker: string): string[] {
  const start = output.indexOf(marker);
  if (start === -1) return [];
  const after = start + marker.length;
  const end = output.indexOf(marker, after);
  if (end === -1) return [];
  const seen = new Set<string>();
  return pathEntries(output.slice(after, end), "darwin").filter((folder) => {
    if (seen.has(folder)) return false;
    seen.add(folder);
    return true;
  });
}

/**
 * Combines the process's current PATH with discovered user PATH entries (Windows registry or POSIX login shell).
 * On macOS/Linux GUI launches where the process only inherited bare system paths (`/usr/bin:/bin:...`), discovered
 * user entries go first so Homebrew/nvm/fnm/volta/bun take precedence over system stubs; in terminal launches the
 * current process PATH stays first so active tool versions (e.g. `nvm use`) win.
 */
export function mergePath(current: string | undefined, discovered: readonly string[], platform: NodeJS.Platform = process.platform): string | undefined {
  if (!discovered.length) return current;
  const delimiter = platform === "win32" ? ";" : ":";
  const keyOf = (folder: string) => (platform === "win32" ? folder.toLowerCase() : folder);
  // Preserve empty POSIX PATH segments (e.g. `:/usr/bin` means current working directory).
  const currentEntries = platform === "win32" ? pathEntries(current, platform) : posixRawEntries(current);
  const preferDiscovered = platform !== "win32" && isBarePosixPath(current);
  const ordered = preferDiscovered ? [...discovered, ...currentEntries] : [...currentEntries, ...discovered];
  const seen = new Set<string>();
  const merged = ordered.filter((folder) => {
    const key = keyOf(folder);
    if ((platform === "win32" && !folder) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return merged.length ? merged.join(delimiter) : current;
}

function runShellProbe(shell: string, args: readonly string[], marker: string, timeoutMs: number): Promise<string[]> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    const killGroup = (signal: NodeJS.Signals) => {
      if (!child?.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Already exited.
        }
      }
    };
    const abort = (force = false) => finish([], force);
    const finish = (entries: string[], force = false) => {
      if (settled) return;
      settled = true;
      activePathProbes.delete(abort);
      clearTimeout(timer);
      child?.stdout?.destroy();
      if (child?.pid) {
        killGroup(force ? "SIGKILL" : "SIGTERM");
        if (!force) setTimeout(() => killGroup("SIGKILL"), 200).unref();
      }
      resolve(entries);
    };
    activePathProbes.add(abort);
    try {
      child = spawn(shell, args, {
        cwd: os.homedir(),
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, TERM: "dumb", DISABLE_AUTO_UPDATE: "true", ZSH_DISABLE_COMPFIX: "true", OMG_PATH_PROBE: "1" },
      });
    } catch {
      finish([]);
      return;
    }
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (output.length < SHELL_PROBE_MAX_BYTES) output += chunk.slice(0, SHELL_PROBE_MAX_BYTES - output.length);
      const parsed = parseShellPath(output, marker);
      // Resolve as soon as both markers arrive instead of waiting for any background child holding stdout open.
      if (parsed.length) finish(parsed);
    });
    timer = setTimeout(() => finish([]), timeoutMs);
    timer.unref();
    child.once("error", () => finish([]));
    child.once("close", (code) => finish(code === 0 ? parseShellPath(output, marker) : []));
    // Never keep an exiting engine alive waiting for a background shell probe.
    child.unref();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
  });
}

interface PosixPathProbe {
  entries: string[];
  /** True when the preferred shell probe succeeded (not a degraded `-lc` fallback after `-ilc` timed out or failed). */
  complete: boolean;
}

async function readPosixShellPath(generation: number): Promise<PosixPathProbe> {
  const fallback = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const candidate = process.env.SHELL;
  const shell = candidate && path.isAbsolute(candidate) && runnable(candidate) ? candidate : fallback;
  const base = path.basename(shell);
  const marker = `__OMG_PATH_${randomBytes(6).toString("hex")}__`;
  const supported = base === "fish" || POSIX_LOGIN_SHELLS.has(base);
  const probeShell = supported ? shell : fallback;
  const script = base === "fish" ? `printf '%s%s%s' '${marker}' (string join : $PATH) '${marker}'` : `printf '%s%s%s' '${marker}' "$PATH" '${marker}'`;
  // Try interactive login first so ~/.zshrc / ~/.bashrc / fish interactive config additions (nvm, fnm, opencode, agy,
  // bun) are included; if that times out or fails, fall back to a fast non-interactive login shell.
  if (supported) {
    const interactive = await runShellProbe(probeShell, ["-ilc", script], marker, SHELL_PROBE_TIMEOUT_MS);
    if (interactive.length) return { entries: interactive, complete: true };
  }
  if (generation !== pathProbeGeneration) return { entries: [], complete: false };
  const login = await runShellProbe(probeShell, ["-lc", script], marker, SHELL_FALLBACK_TIMEOUT_MS);
  return { entries: login, complete: !supported && login.length > 0 };
}

/**
 * Extracts full registry key paths whose leaf name starts with `prefix` (case-insensitive) from `reg.exe query /k`,
 * sorted newest version first.
 */
export function parseRegSubkeys(output: string, prefix: string): string[] {
  const lowerPrefix = prefix.toLowerCase();
  const seen = new Set<string>();
  const matches: string[] = [];
  for (const raw of output.split(/[\r\n]+/)) {
    const line = raw.trim();
    const slash = line.lastIndexOf("\\");
    if (slash === -1) continue;
    const leaf = line.slice(slash + 1);
    if (!leaf.toLowerCase().startsWith(lowerPrefix)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(line);
  }
  return matches.sort((a, b) => {
    const leafA = a.slice(a.lastIndexOf("\\") + 1);
    const leafB = b.slice(b.lastIndexOf("\\") + 1);
    return leafB.localeCompare(leafA, "en", { numeric: true });
  });
}

/** Extracts the string value of `name` (`REG_SZ` / `REG_EXPAND_SZ`) from `reg.exe query /v` output. */
export function parseRegValue(output: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^\\s*${escaped}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, "im");
  const value = pattern.exec(output)?.[1]?.trim();
  return value || undefined;
}

/**
 * Discovers `<PackageRootFolder>\<relativeDir>` directories for installed Windows Store MSIX packages matching
 * `prefix`. Returns `[]` when no matching package is installed (`reg.exe` exit code 1), or `undefined` on transient
 * execution failures/timeouts so callers keep their last good cache.
 */
async function readWindowsMsixDirs(prefix: string, relativeDir: string, signal?: AbortSignal): Promise<string[] | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(REG, ["query", WINDOWS_MSIX_PACKAGES_KEY, "/f", prefix, "/k"], {
      encoding: "utf8",
      timeout: SHELL_FALLBACK_TIMEOUT_MS,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    }));
  } catch (cause) {
    const error = cause as { code?: number | string; killed?: boolean };
    return error.code === 1 && !error.killed ? [] : undefined;
  }
  const keys = parseRegSubkeys(stdout, prefix);
  if (!keys.length) return [];
  const dirs: string[] = [];
  let failed = false;
  for (const key of keys) {
    try {
      const value = await execFileAsync(REG, ["query", key, "/v", "PackageRootFolder"], {
        encoding: "utf8",
        timeout: SHELL_FALLBACK_TIMEOUT_MS,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      const root = parseRegValue(value.stdout, "PackageRootFolder");
      if (root) dirs.push(path.win32.join(root, relativeDir));
    } catch {
      failed = true;
    }
  }
  return dirs.length || !failed ? dirs : undefined;
}

const WINDOWS_DISCOVERY_SCRIPT = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "$d=@(try{[IO.DriveInfo]::GetDrives()|Where-Object{$_.DriveType -eq 'Fixed'}|ForEach-Object{$_.Name.Substring(0,2)}}catch{})",
  "$a=@(try{foreach($h in [Microsoft.Win32.Registry]::CurrentUser,[Microsoft.Win32.Registry]::LocalMachine){$b=$h.OpenSubKey('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths');if($b){try{foreach($n in $b.GetSubKeyNames()){try{$s=$b.OpenSubKey($n);if($s){try{$v=$s.GetValue('');if($v -is [string] -and $v){@{k=$n;v=$v}}}finally{$s.Dispose()}}}catch{}}}finally{$b.Dispose()}}}}catch{})",
  "@{path=@([Environment]::GetEnvironmentVariable('Path','User'),[Environment]::GetEnvironmentVariable('Path','Machine'));drives=$d;appPaths=$a}|ConvertTo-Json -Compress -Depth 3",
].join("\n");

/** Extracts unique uppercase Windows drive letters (`C:`, `E:`) from raw strings. */
export function normalizeWindowsDrives(drives: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of drives) {
    if (typeof raw !== "string") continue;
    const match = /^([A-Za-z]):/.exec(raw.trim());
    if (!match) continue;
    const drive = `${match[1]!.toUpperCase()}:`;
    if (seen.has(drive)) continue;
    seen.add(drive);
    out.push(drive);
  }
  return out;
}

/** Parses the JSON payload from the Windows PowerShell discovery probe (user/machine PATH, fixed drives, App Paths). */
export function parseWindowsDiscovery(
  output: string,
  systemDrive = "C:",
): { path: string[]; drives: string[]; appPaths: Map<string, string> } | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  let parsed: { path?: unknown; drives?: unknown; appPaths?: unknown };
  try {
    parsed = JSON.parse(trimmed) as { path?: unknown; drives?: unknown; appPaths?: unknown };
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const rawPaths = Array.isArray(parsed.path) ? parsed.path : typeof parsed.path === "string" ? [parsed.path] : [];
  const pathList = parseWindowsPath(rawPaths.filter((item): item is string => typeof item === "string").join("\n"));

  const rawDrives = Array.isArray(parsed.drives) ? parsed.drives : typeof parsed.drives === "string" ? [parsed.drives] : [];
  const preferredDrive = /^[A-Za-z]:/.test(systemDrive) ? `${systemDrive[0]!.toUpperCase()}:` : "C:";
  const drives = normalizeWindowsDrives(rawDrives).sort((a, b) =>
    a === preferredDrive ? -1 : b === preferredDrive ? 1 : a.localeCompare(b),
  );

  const rawAppPaths = Array.isArray(parsed.appPaths) ? parsed.appPaths : parsed.appPaths && typeof parsed.appPaths === "object" ? [parsed.appPaths] : [];
  const appPaths = new Map<string, string>();
  for (const entry of rawAppPaths) {
    if (!entry || typeof entry !== "object") continue;
    const { k, v } = entry as { k?: unknown; v?: unknown };
    if (typeof k !== "string" || typeof v !== "string") continue;
    const key = k.trim().toLowerCase();
    const file = v.trim().replace(/^"(.*)"$/, "$1").trim();
    // Require a local drive-letter path; reject relative paths and remote UNC shares (`\\server\share`) from App Paths.
    if (!key || !file || !/^[A-Za-z]:[\\/]/.test(file) || appPaths.has(key)) continue;
    appPaths.set(key, file);
  }
  return { path: pathList, drives, appPaths };
}

const EMPTY_APP_PATHS: ReadonlyMap<string, string> = new Map();

/** Cached `<PackageRootFolder>\app\resources` directories for Microsoft Store `OpenAI.Codex_*` packages on Windows. */
export const codexStoreDirs = (): readonly string[] => (process.env.OMG_PATH_PROBE === "1" ? [] : cachedCodexStoreDirs);

/** Cached local fixed drive letters on Windows (e.g. `["C:", "E:"]`, system drive first). */
export const windowsFixedDrives = (): readonly string[] => (process.env.OMG_PATH_PROBE === "1" ? [] : cachedWindowsDrives);

/** Looks up a bare command name in Windows Registry `App Paths` (`blender` → `blender.exe`). */
export function windowsAppPath(command: string, appPaths?: ReadonlyMap<string, string>): string | undefined {
  const table = appPaths ?? (process.env.OMG_PATH_PROBE === "1" ? EMPTY_APP_PATHS : cachedWindowsAppPaths);
  const key = command.trim().toLowerCase();
  if (!key) return undefined;
  return table.get(key) ?? (key.endsWith(".exe") ? undefined : table.get(`${key}.exe`));
}

/**
 * Refreshes the cached user PATH from the OS (Windows registry, or POSIX login shell when the process only inherited
 * bare GUI system paths such as `/usr/bin:/bin:/usr/sbin:/sbin`). Coalesced and TTL-throttled so concurrent lookups
 * share one probe and keep using the last good result while a refresh is in flight.
 */
export function refreshUserPath(options?: { force?: boolean }): Promise<void> | undefined {
  if (process.env.OMG_PATH_PROBE === "1") return undefined;
  if (userPathRefresh) return userPathRefresh;
  if (!options?.force) {
    if (process.platform !== "win32" && !isBarePosixPath(process.env.PATH)) return undefined;
    if (performance.now() < userPathNextAt) return undefined;
  }
  const generation = pathProbeGeneration;
  let nextTtlMs = process.platform === "win32" ? WINDOWS_PATH_RETRY_MS : POSIX_PATH_RETRY_MS;
  const pending = Promise.resolve()
    .then(async () => {
      if (process.platform === "win32") {
        const controller = new AbortController();
        const stop = () => controller.abort();
        activePathProbes.add(stop);
        try {
          const [probeResult, storeDirs] = await Promise.all([
            execFileAsync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_DISCOVERY_SCRIPT], {
              encoding: "utf8",
              timeout: SHELL_PROBE_TIMEOUT_MS,
              windowsHide: true,
              signal: controller.signal,
            }).catch(() => undefined),
            readWindowsMsixDirs("OpenAI.Codex_", "app\\resources", controller.signal),
          ]);
          if (generation === pathProbeGeneration) {
            if (probeResult) {
              const discovered = parseWindowsDiscovery(probeResult.stdout, envValue(process.env, "SystemDrive", "win32") ?? "C:");
              if (discovered) {
                if (discovered.path.length) {
                  cachedUserPath = discovered.path;
                  nextTtlMs = WINDOWS_PATH_TTL_MS;
                }
                if (discovered.drives.length) cachedWindowsDrives = discovered.drives;
                cachedWindowsAppPaths = discovered.appPaths;
              }
            }
            if (storeDirs !== undefined) cachedCodexStoreDirs = storeDirs;
          }
        } finally {
          activePathProbes.delete(stop);
        }
      } else {
        const probe = await readPosixShellPath(generation);
        if (generation === pathProbeGeneration) {
          if (probe.complete && probe.entries.length) {
            cachedUserPath = probe.entries;
            nextTtlMs = POSIX_PATH_TTL_MS;
          } else {
            // Never overwrite an already-discovered interactive PATH with a bare `-lc` fallback after a wake/CPU timeout.
            if (!cachedUserPath.length && probe.entries.length) cachedUserPath = probe.entries;
            nextTtlMs = POSIX_PATH_RETRY_MS;
          }
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      const now = performance.now();
      if (generation === pathProbeGeneration) {
        userPathReadAt = now;
        userPathNextAt = now + nextTtlMs;
      }
      if (userPathRefresh === pending) userPathRefresh = undefined;
    });
  userPathRefresh = pending;
  return pending;
}

/**
 * For a list (chats, agents, plugins): waits for the user's PATH only until it has been read once. Later refreshes run
 * in the background, as a lookup's do (`onPath`), so a list never waits for one: on Windows it starts PowerShell,
 * seconds before it answers (#1810). Something not found still waits for a fresh one (`refreshUserPath`).
 */
export function userPathRead(): Promise<void> | undefined {
  const refreshing = refreshUserPath();
  return userPathReadAt === -Infinity ? refreshing : undefined;
}

const activeUserPath = (): readonly string[] => (process.env.OMG_PATH_PROBE === "1" ? [] : cachedUserPath);

/** The inherited PATH merged with discovered user PATH entries (Windows registry or POSIX login shell). */
export function inheritedPath(): string | undefined {
  return mergePath(envValue(process.env, "PATH"), activeUserPath());
}

/**
 * `file` as TAR is to be given it, run in `cwd`: relative to that folder. Windows' tar reads its arguments in the ANSI
 * code page, so an absolute path under a folder named outside it (a Cyrillic user name on English Windows, a Chinese
 * one on Russian Windows) reaches it as `????` and nothing unpacks (libarchive/libarchive#2092); the working folder
 * reaches it whole. A file on another drive stays absolute.
 */
export function tarPath(cwd: string, file: string): string {
  return path.relative(cwd, file) || ".";
}

/** Why a TAR run failed, in words for an error message: its output exceeded the limit, it didn't start, tar's own message, or how it ended. */
export function tarFailure(result: { error?: NodeJS.ErrnoException; status: number | null; signal?: NodeJS.Signals | null; stderr?: string }): string {
  if (result.error?.code === "ENOBUFS") return `${path.basename(TAR)} exceeded the output capture limit`;
  if (result.error) return `${path.basename(TAR)} couldn't start (${result.error.message})`;
  const said = result.stderr?.trim();
  if (said) return said;
  return result.signal ? `tar was stopped (${result.signal})` : `tar exited with code ${result.status} and said nothing`;
}

/** Selects `0:0` tar ownership flags supported by a Linux `tar --version` banner (omitting them for BusyBox tar). */
export function linuxTarOwnerFlags(versionOutput: string): readonly string[] {
  if (/\bGNU tar\b/i.test(versionOutput)) return ["--owner=0", "--group=0", "--numeric-owner"];
  if (/\b(?:bsdtar|libarchive)\b/i.test(versionOutput)) return ["--uid", "0", "--gid", "0", "--uname", "", "--gname", ""];
  return [];
}

let cachedLinuxTarFlags: readonly string[] | undefined;

function detectLinuxTarOwnerFlags(): readonly string[] {
  if (cachedLinuxTarFlags) return cachedLinuxTarFlags;
  const probe = spawnSync(TAR, ["--version"], { encoding: "utf8", windowsHide: true });
  const banner = probe.status === 0 ? `${probe.stdout ?? ""}\n${probe.stderr ?? ""}` : "";
  cachedLinuxTarFlags = linuxTarOwnerFlags(banner);
  return cachedLinuxTarFlags;
}

/**
 * Packs `entries` under `cwd` into a portable `.tar.gz` at `archive`: suppresses macOS AppleDouble (`._*`) sidecars
 * and extended-attribute/flag/ACL PAX headers, and normalizes ownership to `0:0` when the host `tar` supports it
 * (GNU tar / bsdtar) so Linux containers and Windows unpack cleanly without `chown` errors or xattr warnings.
 */
export function createTarGz(cwd: string, archive: string, entries: readonly string[]) {
  const platformFlags =
    process.platform === "darwin"
      ? ["--no-mac-metadata", "--no-xattrs", "--no-fflags", "--no-acls", "--uid", "0", "--gid", "0", "--uname", "", "--gname", ""]
      : process.platform === "linux"
        ? detectLinuxTarOwnerFlags()
        : [];
  return spawnSync(TAR, [...platformFlags, "-czf", tarPath(cwd, archive), ...entries], {
    cwd,
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    encoding: "utf8",
    windowsHide: true,
  });
}

/**
 * Safely extracts a `.tar.gz` archive into `out`: validates entry types (files and directories only; no symlinks,
 * hardlinks, or special files), rejects absolute or `..` paths, enforces entry and unpacked-size limits, and verifies
 * that every extracted path resolves inside `out`.
 */
export async function extractTarGz(
  archive: string,
  out: string,
  options: { label?: string; maxEntries?: number; maxBytes?: number } = {},
): Promise<void> {
  const label = options.label ?? "The archive";
  const maxEntries = options.maxEntries ?? 10_000;
  const maxBytes = options.maxBytes ?? 250 * 1024 * 1024;
  const archiveArg = tarPath(out, archive);
  const listed = spawnSync(TAR, ["-tvzf", archiveArg], { cwd: out, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (listed.status !== 0) throw new EngineError("invalid_input", `${label} didn't unpack: ${tarFailure(listed)}`);
  const lines = listed.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length > maxEntries) throw new EngineError("invalid_input", `${label} has more than ${maxEntries} entries`);
  for (const line of lines) {
    if (!/^[-d]/.test(line)) throw new EngineError("invalid_input", `${label} contains a link or special file, which isn't allowed`);
  }
  const names = spawnSync(TAR, ["-tzf", archiveArg], { cwd: out, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (names.status !== 0) throw new EngineError("invalid_input", `${label} didn't unpack: ${tarFailure(names)}`);
  const nameLines = names.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  if (nameLines.length !== lines.length) throw new EngineError("invalid_input", `${label} contains an unsafe path`);
  for (const raw of nameLines) {
    const clean = raw.replace(/^(?:\.\/)+/, "");
    if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.split(/[\\/]/).includes(".."))
      throw new EngineError("invalid_input", `${label} contains an unsafe path (${raw})`);
  }
  const result = spawnSync(TAR, ["-xzf", archiveArg], { cwd: out, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new EngineError("invalid_input", `${label} didn't unpack: ${tarFailure(result)}`);
  const realOut = await realpath(out);
  const realPrefix = `${realOut}${path.sep}`;
  let totalBytes = 0;
  let totalEntries = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      const info = await lstat(full);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
        throw new EngineError("invalid_input", `${label} contains a symlink or special file, which isn't allowed`);
      const resolved = await realpath(full);
      if (!resolved.startsWith(realPrefix)) throw new EngineError("invalid_input", `${label} escapes its extraction folder`);
      totalEntries++;
      if (totalEntries > maxEntries) throw new EngineError("invalid_input", `${label} has more than ${maxEntries} entries`);
      if (info.isDirectory()) await walk(full);
      else {
        totalBytes += info.size;
        if (totalBytes > maxBytes) throw new EngineError("invalid_input", `${label} unpacks larger than ${Math.round(maxBytes / (1024 * 1024))} MB`);
      }
    }
  };
  await walk(realOut);
}

/** The file `name` names in `folder`, if there is one (on Windows trying PATHEXT's extensions). */
export function programIn(folder: string, name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const extensions = platform === "win32" && !path.extname(name) ? (envValue(env, "PATHEXT", platform) ?? WINDOWS_PROGRAM_EXTENSIONS).split(";").filter(Boolean) : [""];
  for (const extension of extensions) {
    const file = path.join(folder, name + extension.toLowerCase());
    try {
      if (statSync(file).isFile()) return file;
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

/** Whether `file` is a file with a program extension on Windows or execute permission elsewhere. */
export function runnable(file: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (platform === "win32") {
      const extension = path.extname(file).toLowerCase();
      const extensions = [WINDOWS_PROGRAM_EXTENSIONS, envValue(env, "PATHEXT", platform) ?? ""].flatMap((value) => value.split(";"));
      if (!extension || !extensions.some((candidate) => candidate.toLowerCase() === extension)) return false;
    } else accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The program at a path, as the engine will start it: the file, or on Windows the file that `…\editor` names
 * (`editor.exe`, `editor.cmd`). Undefined for a folder, or for anything else that isn't a program.
 */
export function programAt(file: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const named = programIn(path.dirname(file), path.basename(file), env, platform) ?? file;
  return runnable(named, env, platform) ? named : undefined;
}

/**
 * The executable and leading arguments an npm, pnpm or Yarn `.cmd` shim runs — either a native `.exe` directly
 * (`#1090`/`#925`), or a `.js`/`.cjs`/`.mjs` script via Node (the shim's own `node.exe`, else the engine's):
 * cmd.exe can't pass an argument with a line break (cross-spawn refuses one), and a chat's instructions have them.
 */
export function shimTarget(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } | undefined {
  const file = path.isAbsolute(command) ? (programAt(command, env, platform) ?? command) : onPath(command, env, { platform });
  if (!file || !/\.cmd$/i.test(file)) return undefined;
  let text: string;
  try {
    if (statSync(file).size > 8_192) return undefined;
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const dir = path.dirname(file);
  const resolveTarget = (raw: string): string | undefined => {
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    if (!parts.length) return undefined;
    const target = path.resolve(dir, ...parts);
    return existsSync(target) ? target : undefined;
  };
  const programs = [...text.matchAll(/\bSET\s+(?:"_prog=([^"]*)"|_prog=([^\r\n&]*))/gi)]
    .map((found) => (found[1] ?? found[2] ?? "").trim())
    .filter(Boolean);
  const exeMatch = /(?:^|[&|]\s*|\btitle\s+[^\r\n&]+&\s*)[ \t]*@?"%~?dp0%?\\?([^"\r\n%]+\.exe)"\s+%\*/im.exec(text);
  if (exeMatch && programs.length === 0) {
    const target = resolveTarget(exeMatch[1]!);
    if (target) return { file: target, args: [] };
  }
  const match = /"%~?dp0%?\\?([^"\r\n%]+)"\s+%\*/i.exec(text);
  if (!match) return undefined;
  const target = resolveTarget(match[1]!);
  if (!target || !/\.[cm]?js$/i.test(target) || !/\bnode(?:\.exe)?\b/i.test(text)) return undefined;
  if (programs.length > 0 && !programs.every((program) => /(?:^|[\\/])node(?:\.exe)?$/i.test(program))) return undefined;
  const node = path.join(dir, "node.exe");
  return { file: existsSync(node) ? node : process.execPath, args: [target] };
}

/**
 * `spawn`, for a program that may be a Windows `.cmd`. On Windows a console program the engine starts runs hidden so
 * it never allocates or takes over a console window; one started `detached` gets no console at all, and isn't hidden,
 * because hiding would hide the window of a program the person opened (an editor).
 */
export function spawnProgram(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  let env = options.env;
  const current = envValue(process.env, "PATH");
  const updated = activeUserPath().length ? inheritedPath() : current;
  const paths = Object.entries(env ?? process.env).filter(([key]) => (process.platform === "win32" ? key.toLowerCase() === "path" : key === "PATH"));
  // A copied environment inherits the process PATH. Leave a caller's different PATH alone.
  const inherited = !env || env === process.env || (paths.length > 0 && paths.every(([, value]) => value === current));
  const effective = inherited ? updated : envValue(env!, "PATH");
  if ((inherited && updated !== current) || (process.platform === "win32" && paths.length > 1)) {
    env = { ...(env ?? process.env), PATH: effective };
    if (process.platform === "win32") for (const [key] of paths) if (key !== "PATH") delete env[key];
  }
  const shim = process.platform === "win32" && !options.shell && args.some((arg) => /[\r\n]/.test(arg)) ? shimTarget(command, env ?? process.env) : undefined;
  const child = crossSpawn(shim?.file ?? command, shim ? [...shim.args, ...args] : args, { windowsHide: !options.detached, ...options, ...(env ? { env } : {}) });
  if (process.platform !== "win32" && options.detached) detachedChildren.add(child);
  return child;
}

/** One row from POSIX `ps -A -o pid=,ppid=,pgid=,stat=,lstart=`. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** `ps` state: `Z` marks a zombie, and `E` (macOS) a process trying to exit. */
  stat: string;
  start: string;
}

/** Captured process identities per POSIX process group, keyed by `pgid`, to guard against PID reuse. */
export type CapturedProcessGroups = Map<number, Array<{ pid: number; start: string }>>;

const PS_BIN = process.platform === "darwin" ? "/bin/ps" : existsSync("/bin/ps") ? "/bin/ps" : "ps";

/** Parses POSIX `ps -A -o pid=,ppid=,pgid=,stat=,lstart=` output. */
export function parseProcessList(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(pgid) || pgid <= 0) continue;
    rows.push({ pid, ppid, pgid, stat: match[4]!, start: match[5]! });
  }
  return rows;
}

/** Whether a `ps` `stat` value describes a zombie (`Z...`) or a macOS process already trying to exit (`E`, e.g. `RE`/`SE`/`E`). */
export function isZombieOrExitingStat(stat: string): boolean {
  return /^Z|E/.test(stat);
}

/** Whether OS process `pid` currently exists (including processes owned by another user, which fail with `EPERM`). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether POSIX process group `pgid` still has at least one process that is neither a zombie nor exiting. */
export function isGroupAlive(rows: readonly ProcessRow[], pgid: number): boolean {
  return rows.some((row) => row.pgid === pgid && !isZombieOrExitingStat(row.stat));
}

function listProcesses(): Promise<ProcessRow[] | undefined> {
  if (process.platform === "win32") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      const proc = execFile(
        PS_BIN,
        ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="],
        {
          encoding: "utf8",
          timeout: 2_000,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, LC_ALL: "C" },
        },
        (error, stdout) => {
          if (error) return resolve(undefined);
          resolve(parseProcessList(stdout));
        },
      );
      proc.stdin?.end();
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * Captures POSIX process groups of `rootPid`'s descendants that moved into their own process group (e.g. via
 * `setsid`/`setpgid` or a PTY), recording `(pid, start)` per member so later `SIGKILL` escalation verifies identity
 * against PID reuse. Never includes `rootPid`'s own group or the engine's own process group.
 */
export function captureDescendantGroups(
  rows: readonly ProcessRow[],
  rootPid: number,
  options: { useGroup?: boolean; selfPid?: number } = {},
): CapturedProcessGroups {
  const groups: CapturedProcessGroups = new Map();
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return groups;
  const selfPid = options.selfPid ?? process.pid;
  const ownPgid = rows.find((row) => row.pid === selfPid)?.pgid;
  const isProtectedGroup = (pgid: number) => pgid <= 0 || pgid === selfPid || (ownPgid !== undefined && pgid === ownPgid);
  const rootRow = rows.find((row) => row.pid === rootPid);
  const useGroup = options.useGroup ?? true;
  if (!rootRow && (!useGroup || isProtectedGroup(rootPid))) return groups;
  if (rootRow && useGroup && rootRow.pgid !== rootPid) return groups;

  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    let list = children.get(row.ppid);
    if (!list) {
      list = [];
      children.set(row.ppid, list);
    }
    list.push(row);
  }

  const seen = new Set<number>();
  const queue: number[] = [];
  if (rootRow) {
    seen.add(rootPid);
    queue.push(rootPid);
  }
  if (useGroup && !isProtectedGroup(rootPid)) {
    for (const row of rows) {
      if (row.pgid === rootPid && !seen.has(row.pid)) {
        seen.add(row.pid);
        queue.push(row.pid);
      }
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i]!;
    for (const row of children.get(parent) ?? []) {
      if (seen.has(row.pid)) continue;
      seen.add(row.pid);
      queue.push(row.pid);
      if (row.pgid === rootPid || isProtectedGroup(row.pgid)) continue;
      let members = groups.get(row.pgid);
      if (!members) {
        members = [];
        groups.set(row.pgid, members);
      }
      members.push({ pid: row.pid, start: row.start });
    }
  }
  return groups;
}

/**
 * Returns captured process groups that still have at least one non-zombie/non-exiting process AND at least one
 * member still matching its captured `(pid, pgid, start)` identity, preventing kills after PID reuse.
 */
export function survivingCapturedGroups(
  rows: readonly ProcessRow[],
  captured: CapturedProcessGroups,
  selfPid: number = process.pid,
): number[] {
  const ownPgid = rows.find((row) => row.pid === selfPid)?.pgid;
  const live: number[] = [];
  for (const [pgid, members] of captured) {
    if (pgid <= 0 || pgid === selfPid || (ownPgid !== undefined && pgid === ownPgid)) continue;
    if (!isGroupAlive(rows, pgid)) continue;
    const verified = members.some((member) =>
      rows.some((row) => row.pid === member.pid && row.pgid === pgid && row.start === member.start),
    );
    if (verified) live.push(pgid);
  }
  return live;
}

/** Snapshots detached descendant groups of `child` before closing its input or signaling it. Empty on Windows or when `ps` fails. */
export async function snapshotDescendantGroups(
  child: ChildProcess,
  options: { detached?: boolean } = {},
): Promise<CapturedProcessGroups> {
  if (process.platform === "win32" || !child.pid || child.exitCode !== null || child.signalCode !== null) return new Map();
  const rows = await listProcesses();
  if (!rows) return new Map();
  return captureDescendantGroups(rows, child.pid, { useGroup: options.detached ?? detachedChildren.has(child) });
}

export type GroupSignalOutcome = "signaled" | "gone" | "refused";

/**
 * Signals POSIX process group `-pgid` with `signal`.
 * Treats `ESRCH` as `"gone"`, and on `EPERM` inspects `ps` `stat` so macOS zombie/exiting-only groups (`Z`/`E`)
 * are also treated as `"gone"` instead of failing or triggering pointless retries.
 */
export async function signalProcessGroup(
  pgid: number,
  signal: NodeJS.Signals,
  options: { list?: () => Promise<ProcessRow[] | undefined> } = {},
): Promise<GroupSignalOutcome> {
  if (!Number.isSafeInteger(pgid) || pgid <= 0 || pgid === process.pid) return "gone";
  try {
    process.kill(-pgid, signal);
    return "signaled";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") {
      // On macOS, `kill(-pgid, sig)` reports EPERM when every process left in the group is a zombie or exiting
      // (for example, a group leader that exited before Node reaped it).
      const rows = await (options.list ?? listProcesses)();
      if (rows !== undefined && !isGroupAlive(rows, pgid)) return "gone";
      return "refused";
    }
    return "refused";
  }
}

/** Best-effort liveness probe when `ps` is unavailable: true only when `-pgid` accepts signal 0 without error. */
function probeGroupAlive(pgid: number): boolean {
  if (pgid <= 0 || pgid === process.pid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitForChildExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      child.off("exit", done);
      child.off("close", done);
      resolve();
    };
    child.once("exit", done);
    child.once("close", done);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function raceTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  if (ms <= 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    promise.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  return timedOut;
}

/**
 * Stops `child`. On Windows with everything it started: a `.cmd`'s program runs under cmd.exe, which `kill` alone
 * would stop and leave the program running (and its folder in use). On POSIX, signals the whole process group when
 * `child` was spawned detached (its own group leader), treating macOS zombie-group `EPERM` as already gone. Resolves
 * once that is done.
 */
export async function killProgram(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    if (detachedChildren.has(child)) {
      const outcome = await signalProcessGroup(child.pid, signal);
      if (outcome === "signaled" || outcome === "gone") return;
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const taskkill = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    taskkill.once("error", () => {
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
      resolve();
    });
    taskkill.once("close", () => resolve());
  });
}

/**
 * Stops `child` and its entire process tree, waiting for exit. On POSIX, snapshots descendant process groups (such as
 * `setsid`/PTY grandchildren) before sending `SIGTERM`, waits up to `graceMs` even when the group leader exits early
 * or has already exited, verifies `(pid, pgid, start)` identities before escalating to `SIGKILL`, and treats macOS
 * zombie-group `EPERM` as already gone. Never signals the engine's own process group.
 */
export async function killProcessTree(
  child: ChildProcess,
  options: { detached?: boolean; graceMs?: number; earlier?: CapturedProcessGroups; force?: boolean } = {},
): Promise<void> {
  if (!child.pid) return;
  const rootPid = child.pid;
  const useGroup = options.detached ?? detachedChildren.has(child);
  const graceMs = options.force ? 0 : (options.graceMs ?? 3_000);
  const isExited = () => child.exitCode !== null || child.signalCode !== null;
  const exited = waitForChildExit(child);

  if (process.platform === "win32") {
    await killProgram(child, options.force ? "SIGKILL" : "SIGTERM");
    if (!isExited()) await raceTimeout(exited, graceMs || 1_000);
    return;
  }

  if (isExited() && !useGroup && !options.earlier?.size) return;

  // 1. Snapshot descendant process groups BEFORE signaling so orphaned/detached descendants stay identifiable.
  const initialRows = await listProcesses();
  const ownPgid = initialRows?.find((row) => row.pid === process.pid)?.pgid;
  const isProtectedGroup = (pgid: number) => pgid <= 0 || pgid === process.pid || (ownPgid !== undefined && pgid === ownPgid);
  const rootGroupAllowed = useGroup && !isProtectedGroup(rootPid);

  const captured: CapturedProcessGroups = new Map();
  const mergeCaptured = (source?: CapturedProcessGroups) => {
    if (!source) return;
    for (const [pgid, members] of source) {
      if (pgid === rootPid || isProtectedGroup(pgid)) continue;
      let existing = captured.get(pgid);
      if (!existing) {
        existing = [];
        captured.set(pgid, existing);
      }
      for (const member of members) {
        if (!existing.some((each) => each.pid === member.pid && each.start === member.start)) {
          existing.push(member);
        }
      }
    }
  };
  mergeCaptured(options.earlier);
  if ((!isExited() || rootGroupAllowed) && initialRows) {
    mergeCaptured(captureDescendantGroups(initialRows, rootPid, { useGroup: rootGroupAllowed }));
  }

  const rootGroupAlive = (rows: readonly ProcessRow[] | undefined): boolean => {
    if (!rootGroupAllowed) return false;
    if (rows !== undefined) return isGroupAlive(rows, rootPid);
    return probeGroupAlive(rootPid);
  };

  const inspect = async (): Promise<{ survivors: number[]; rootStillAlive: boolean }> => {
    if (isExited() && !rootGroupAllowed && captured.size === 0) {
      return { survivors: [], rootStillAlive: false };
    }
    const rows = await listProcesses();
    if ((!isExited() || rootGroupAllowed) && rows) {
      mergeCaptured(captureDescendantGroups(rows, rootPid, { useGroup: rootGroupAllowed }));
    }
    const survivors = rows ? survivingCapturedGroups(rows, captured) : [];
    const rootStillAlive = !isExited() || rootGroupAlive(rows);
    return { survivors, rootStillAlive };
  };

  const signalTargets = async (signal: NodeJS.Signals, groups: readonly number[], signalRoot: boolean): Promise<void> => {
    if (signalRoot) {
      if (rootGroupAllowed) {
        const outcome = await signalProcessGroup(rootPid, signal);
        if (outcome === "refused" && !isExited()) {
          try {
            child.kill(signal);
          } catch {
            // Already exited.
          }
        }
      } else if (!isExited()) {
        try {
          child.kill(signal);
        } catch {
          // Already exited.
        }
      }
    }
    for (const pgid of groups) {
      if (pgid === rootPid || isProtectedGroup(pgid)) continue;
      await signalProcessGroup(pgid, signal);
    }
  };

  const forceKillAndWait = async (groups: readonly number[], signalRoot: boolean): Promise<void> => {
    await signalTargets("SIGKILL", groups, signalRoot);
    const killDeadline = Date.now() + 1_000;
    if (!isExited()) await raceTimeout(exited, Math.max(0, killDeadline - Date.now()));
    while (Date.now() < killDeadline) {
      if (isExited() && !rootGroupAllowed && captured.size === 0) break;
      const checkRows = await listProcesses();
      const remainingSurvivors = checkRows ? survivingCapturedGroups(checkRows, captured) : [];
      const remainingRoot = !isExited() || rootGroupAlive(checkRows);
      if (!remainingRoot && remainingSurvivors.length === 0) break;
      await delay(25);
    }
  };

  const initialSurvivors = initialRows ? survivingCapturedGroups(initialRows, captured) : [];
  const rootAliveNow = !isExited() || rootGroupAlive(initialRows);
  if (!rootAliveNow && initialSurvivors.length === 0) return;

  if (options.force) {
    await forceKillAndWait(initialSurvivors, rootAliveNow);
    return;
  }

  // 2. Signal root + captured descendant groups with SIGTERM.
  await signalTargets("SIGTERM", initialSurvivors, rootAliveNow);
  const signaled = new Set<number>(initialSurvivors);

  // 3. Wait up to graceMs for both the leader and any surviving descendant groups to exit.
  const deadline = Date.now() + graceMs;
  if (!isExited()) {
    const remaining = deadline - Date.now();
    if (remaining > 0) await raceTimeout(exited, remaining);
  }

  let { survivors, rootStillAlive } = await inspect();

  while ((rootStillAlive || survivors.length > 0) && Date.now() < deadline) {
    const unsignaled = survivors.filter((pgid) => !signaled.has(pgid));
    if (unsignaled.length) {
      await signalTargets("SIGTERM", unsignaled, false);
      for (const pgid of unsignaled) signaled.add(pgid);
    }
    const sleepMs = Math.min(50, Math.max(1, deadline - Date.now()));
    await delay(sleepMs);
    ({ survivors, rootStillAlive } = await inspect());
  }

  // 4. Escalate to SIGKILL on surviving root + verified `(pid, pgid, start)` descendant groups.
  if (rootStillAlive || survivors.length > 0) {
    await forceKillAndWait(survivors, rootStillAlive);
  }
}

/**
 * Where `command` is on the PATH (merged with the cached user PATH when searching `process.env`, then `extra`
 * fallback folders).
 */
export function onPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { extra?: readonly string[]; accept?: (file: string) => boolean; platform?: NodeJS.Platform } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const current = envValue(env, "PATH", platform);
  const useLive = env === process.env && platform === process.platform;
  if (useLive) void refreshUserPath();
  const userDirs = activeUserPath();
  const base = useLive && userDirs.length ? mergePath(current, userDirs, platform) : current;
  const keyOf = (folder: string) => (platform === "win32" ? folder.toLowerCase() : folder);
  const seen = new Set<string>();
  const folders = [...pathEntries(base, platform), ...(options.extra ?? [])].filter((folder) => {
    const key = keyOf(folder);
    if (!folder || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const folder of folders) {
    const found = programIn(folder, command, env, platform);
    if (found && (!options.accept || options.accept(found))) return found;
  }
  return undefined;
}

/**
 * Starts a program that outlives this call (a file manager, an editor) and resolves once it has started. The one on
 * the PATH, on Windows too, where Windows' own folder (explorer, notepad) would otherwise come first.
 */
export async function openProgram(command: string, args: readonly string[]): Promise<void> {
  let found = onPath(command);
  if (!found) {
    await refreshUserPath();
    found = onPath(command);
  }
  // Explorer reads its own command line: `/select,"<path>"` and `"<path>"`. Node's quoting of the whole argument opens
  // Documents or the Desktop instead when the path has a space or a comma.
  const explorer = process.platform === "win32" && /^explorer(\.exe)?$/i.test(path.basename(found ?? command));
  const given = explorer ? args.map((arg) => arg.replace(/^(\/select,)?(.*)$/s, '$1"$2"')) : args;
  return new Promise((resolve, reject) => {
    const child = spawnProgram(found ?? command, given, { stdio: "ignore", detached: true, ...(explorer ? { windowsVerbatimArguments: true } : {}) });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** Opens a folder in the OS file manager (Finder / Explorer / xdg-open). */
export async function openFolder(folder: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  await openProgram(command, [folder]).catch(() => {
    throw new EngineError("unavailable", `${command} couldn't be started.`);
  });
}

const TRASH_TIMEOUT_MS = 15_000;

/**
 * Moves `folder` to the operating system's Trash / Recycle Bin without ever falling back to permanent deletion.
 * Uses native OS primitives: `/usr/bin/trash` (macOS 14+) or Finder AppleScript on macOS, .NET
 * `FileSystem.DeleteDirectory(..., SendToRecycleBin)` via PowerShell on Windows, and `gio` / `kioclient5` /
 * `trash-put` on Linux.
 */
export async function trashFolder(folder: string): Promise<void> {
  const errorDetail = (cause: unknown) =>
    (cause as { stderr?: string }).stderr?.trim() || (cause instanceof Error ? cause.message : String(cause));
  const trashFailed = (detail: string, bin = "Trash") =>
    new EngineError("unavailable", `Could not move ${path.basename(folder)} to the ${bin} (${detail}). Remove it from the list only, or delete the folder manually.`);

  if (process.platform === "darwin") {
    try {
      if (runnable("/usr/bin/trash")) {
        await execFileAsync("/usr/bin/trash", [folder], { encoding: "utf8", timeout: TRASH_TIMEOUT_MS });
      } else {
        await execFileAsync(
          "/usr/bin/osascript",
          ["-e", "on run argv", "-e", 'tell application "Finder" to delete POSIX file (item 1 of argv)', "-e", "end run", "--", folder],
          { encoding: "utf8", timeout: TRASH_TIMEOUT_MS },
        );
      }
      return;
    } catch (cause) {
      throw trashFailed(errorDetail(cause));
    }
  }
  if (process.platform === "win32") {
    const script =
      // The error as UTF-8, led by its type's name: Windows PowerShell writes in the console's code page otherwise, and a
      // message in the system's language wouldn't say it was busy in words checked here.
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; try { Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:OMG_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin') } catch { [Console]::Error.WriteLine($_.Exception.GetType().Name + ': ' + $_.Exception.Message); exit 1 }";
    for (let tries = 0; ; tries++) {
      try {
        await execFileAsync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
          env: { ...process.env, OMG_TRASH_TARGET: folder },
          encoding: "utf8",
          timeout: TRASH_TIMEOUT_MS,
          windowsHide: true,
        });
        return;
      } catch (cause) {
        const detail = errorDetail(cause);
        const busy = /used by another process|being used|EBUSY|EPERM|EACCES|IOException/i.test(detail);
        if (!busy || tries >= 15) throw trashFailed(detail, "Recycle Bin");
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
  }
  const candidates: readonly [string, readonly string[]][] = [
    ["gio", ["trash", folder]],
    ["kioclient5", ["move", folder, "trash:/"]],
    ["trash-put", [folder]],
  ];
  for (const [command, args] of candidates) {
    const resolved = onPath(command);
    if (!resolved) continue;
    try {
      await execFileAsync(resolved, [...args], { encoding: "utf8", timeout: TRASH_TIMEOUT_MS });
      return;
    } catch (cause) {
      throw trashFailed(errorDetail(cause));
    }
  }
  throw new EngineError(
    "unavailable",
    "No system trash command (gio, kioclient5, or trash-put) is available on this computer. Remove the project from the list only, or delete the folder manually.",
  );
}

export interface Ran {
  stdout: string;
  stderr: string;
  /** The exit code; null when it was killed (the time ran out, the call was cancelled). */
  code: number | null;
}

/** The `Error` an aborted `AbortSignal` carries, or a standard `AbortError` when it carried none. */
export const abortError = (signal?: AbortSignal): Error =>
  signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("The operation was aborted"), { name: "AbortError" });

/**
 * Runs `command` to the end and gives what it printed, as `execFile` would; rejects only when it couldn't start.
 * `timeout` kills it after that many milliseconds; output past `maxBuffer` bytes is dropped.
 */
export function execProgram(command: string, args: readonly string[], options: SpawnOptions & { timeout?: number; maxBuffer?: number; input?: string } = {}): Promise<Ran> {
  const { timeout, maxBuffer = 1024 * 1024, input, signal, ...spawnOptions } = options;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32" ? (spawnOptions.detached ?? true) : spawnOptions.detached;
    const child = spawnProgram(command, args, { ...spawnOptions, ...(detached !== undefined ? { detached } : {}), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let terminating = false;
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      void killProcessTree(child, { detached, graceMs: 500 });
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      terminate();
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError(signal));
    };
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout = (stdout + chunk).slice(0, maxBuffer)));
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(0, maxBuffer)));
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
    const timer = timeout ? setTimeout(terminate, timeout) : undefined;
    timer?.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", (cause) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(cause);
    });
    child.once("close", (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ stdout, stderr, code: closeSignal ? null : code });
    });
  });
}

/** A JSON record a program reads or writes, such as an agent's or an MCP server's. */
export type Message = Record<string, any>;

/**
 * A record as a line for a program to read: JSON with U+2028 and U+2029 escaped, which JSON may hold as they are but a
 * reader splitting lines with Node's readline would cut at.
 */
export function recordLine(record: unknown): string {
  return `${JSON.stringify(record).replace(/[\u2028\u2029]/g, (separator) => `\\u${separator.charCodeAt(0).toString(16)}`)}\n`;
}

/**
 * Splits text that comes in pieces into lines, at "\n" only: a JSON record may hold U+2028, which Node's readline would
 * take for a line end and cut the record at. A long line's pieces are joined once, when it ends.
 */
export class Lines {
  readonly #line: (line: string) => void;
  #pieces: string[] = [];

  constructor(line: (line: string) => void) {
    this.#line = line;
  }

  push(text: string): void {
    let start = 0;
    let end: number;
    while ((end = text.indexOf("\n", start)) >= 0) {
      this.#pieces.push(text.slice(start, end));
      this.#take();
      start = end + 1;
    }
    if (start < text.length) this.#pieces.push(text.slice(start));
  }

  /** The text is all there: a last line without "\n" is one too. */
  end(): void {
    if (this.#pieces.length) this.#take();
  }

  /** Unterminated text buffered since the last newline, for diagnostics if a stream stalls. */
  tail(): string {
    return this.#pieces.join("").replace(/^\uFEFF/, "").replace(/\r$/, "");
  }

  #take(): void {
    const line = this.#pieces.join("").replace(/^\uFEFF/, "").replace(/\r$/, "");
    this.#pieces = [];
    if (line.trim()) this.#line(line);
  }
}

/** Calls `record` with each JSON object a program writes, one a line; non-object lines go to `onText` when given. */
export function readRecords(
  stream: Readable,
  record: (record: Message) => void,
  options?: { onText?: (line: string) => void; onEnd?: () => void; onError?: (cause: unknown, line: string) => void },
): { tail(): string } {
  const decoder = new StringDecoder("utf8");
  const lines = new Lines((line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      options?.onText?.(line);
      return;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (options?.onError) {
        try {
          record(parsed as Message);
        } catch (cause) {
          options.onError(cause, line);
        }
      } else {
        record(parsed as Message);
      }
    } else options?.onText?.(line);
  });
  stream.on("data", (chunk: Buffer) => lines.push(decoder.write(chunk)));
  stream.on("error", (cause) => options?.onError?.(cause, ""));
  stream.on("end", () => {
    lines.push(decoder.end());
    lines.end();
    options?.onEnd?.();
  });
  return { tail: () => lines.tail() };
}
