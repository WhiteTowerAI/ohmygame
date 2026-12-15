import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as electron from "electron";
import { availableDiskBytes } from "../daemon/move-over-settings.js";
import type { MoveOverState } from "../shared/move-over.js";

/** Where the new OhMyGame's releases live: R2 mirror first, GitHub releases fallback. */
export const DEFAULT_MIRRORS = [
  "https://updates.ohmygame.ai/desktop/omg/latest",
  "https://github.com/WhiteTowerAI/ohmygame/releases/latest/download",
] as const;

export interface InstalledBeta6 {
  appPath: string;
  omgPath: string;
}

export interface MoveOverDesktopOptions {
  mirrors?: readonly string[];
  arch?: string;
  fetcher?: typeof fetch;
  run?: (command: string, args: string[], opts?: { timeoutMs?: number }) => Promise<void>;
  spawnDetached?: (command: string, args: string[]) => void;
  currentAppPath?: string;
  stagingBase?: string;
  quit?: () => void;
  pid?: number;
  execPath?: string;
  /** Optional test hook overriding free disk space (in bytes) for a directory. */
  freeSpaceBytes?: (directory: string) => Promise<number | undefined>;
}

/**
 * Detached macOS handoff script invoked via `/bin/sh -c` with positional parameters:
 *   $1 = legacy app PID to wait for
 *   $2 = staged OhMyGame.app path
 *   $3 = target OhMyGame.app path
 *   $4 = staging directory to clean up
 *   $5 = CLI bin directory (e.g. ~/.local/bin)
 *   $6 = optional space-separated validated agent setup targets
 */
export const MAC_SWAP_SCRIPT = `
set -u
i=0
while [ "$i" -lt 240 ] && kill -0 "$1" 2>/dev/null; do
  sleep 0.5
  i=$((i + 1))
done
if kill -0 "$1" 2>/dev/null; then exit 1; fi
if [ -x /usr/bin/defaults ]; then
  bid=$(/usr/bin/defaults read "$2/Contents/Info" CFBundleIdentifier 2>/dev/null || true)
  if [ -n "$bid" ] && [ "$bid" != "ai.ohmygame.desktop" ]; then
    exit 1
  fi
fi
mkdir -p "$(dirname "$3")" || exit 1
backup=""
if [ -e "$3" ] || [ -L "$3" ]; then
  backup="\${3}.v5-old.$$"
  rm -rf "$backup"
  mv "$3" "$backup" || exit 1
fi
if ! mv "$2" "$3"; then
  rm -rf "$3" 2>/dev/null || true
  [ -n "$backup" ] && mv "$backup" "$3" 2>/dev/null || true
  exit 1
fi
[ -n "$backup" ] && rm -rf "$backup"
if [ -n "\${5:-}" ]; then
  mkdir -p "$5"
  for name in omg ohmygame; do
    link="$5/$name"
    if [ ! -e "$link" ] && [ ! -L "$link" ]; then
      ln -sf "$3/Contents/MacOS/omg" "$link"
    elif [ -L "$link" ]; then
      target=$(readlink "$link" 2>/dev/null || true)
      case "$target" in
        *OhMyGame.app* | */omg)
          ln -sf "$3/Contents/MacOS/omg" "$link"
          ;;
      esac
    fi
  done
fi
if [ -n "\${6:-}" ]; then
  for agent in $6; do
    if [ "$agent" = "auto" ]; then
      "$3/Contents/MacOS/omg" setup >/dev/null 2>&1 || true
    else
      "$3/Contents/MacOS/omg" setup "$agent" >/dev/null 2>&1 || true
    fi
  done
fi
rm -rf "$4"
/usr/bin/open -n "$3"
`.trim();

const VALID_SETUP_AGENT = /^(auto|claude|codex|antigravity|opencode)$/;

/**
 * This app's per-user Electron uninstaller on Windows, which open() runs once the new app has started.
 * Only for an install under %LOCALAPPDATA% (an all-users install would ask for admin rights) and never when this
 * folder holds the new app too. The data folder stays: the uninstaller keeps app data unless told otherwise.
 */
export function legacyWindowsUninstaller(
  execPath: string,
  beta6: InstalledBeta6,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const dir = path.dirname(execPath);
  const uninstaller = path.join(dir, "Uninstall OhMyGame.exe");
  if (!existsSync(uninstaller)) return undefined;
  // Windows paths compare without case.
  const key = (value: string) => path.resolve(value).toLowerCase() + path.sep;
  const inside = (child: string, parent: string) => key(child).startsWith(key(parent));
  const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  if (!inside(dir, localAppData)) return undefined;
  if (inside(beta6.appPath, dir) || inside(beta6.omgPath, dir)) return undefined;
  return uninstaller;
}

/**
 * Detached PowerShell for Windows: once this app and every program from its folder have exited, runs a copy of its
 * uninstaller from %TEMP% (`_?=` makes it wait and lets it remove the folder) silently. NSIS shortcuts named OhMyGame
 * now open the new app (its installer wrote the same names), so `--keep-shortcuts` leaves them; the data folder stays
 * (deleteAppDataOnUninstall is off). What it does goes to %TEMP%\ohmygame-v5-uninstall.log.
 * Arguments for cmd.exe: a PowerShell started `detached` gets no console and exits at once without running anything,
 * and one started attached doesn't outlive this app; `start /b` from a detached cmd does both (tried on windows-latest).
 */
export function windowsUninstallCommand(pid: number, uninstaller: string): string[] {
  const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;
  const dir = path.dirname(uninstaller);
  const script = [
    "$ErrorActionPreference = 'Continue'",
    "Start-Transcript -LiteralPath (Join-Path $env:TEMP 'ohmygame-v5-uninstall.log') -Append | Out-Null",
    `Wait-Process -Id ${pid} -Timeout 120 -ErrorAction SilentlyContinue`,
    `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'The old app is still running.'; exit 1 }`,
    `$dir = ${quote(dir)}`,
    "$prefix = $dir.TrimEnd('\\') + '\\'",
    "$running = @()",
    "for ($i = 0; $i -lt 60; $i++) {",
    "  $running = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, 'OrdinalIgnoreCase') })",
    "  if (-not $running.Count) { break }",
    "  Start-Sleep -Seconds 1",
    "}",
    "if ($running.Count) { 'Still running: ' + (($running | ForEach-Object { $_.ExecutablePath }) -join ', ') }",
    "$copy = Join-Path $env:TEMP ('ohmygame-v5-uninstall-' + $PID + '.exe')",
    `Copy-Item -LiteralPath ${quote(uninstaller)} -Destination $copy -Force`,
    "$exit = $null",
    "for ($attempt = 0; $attempt -lt 3 -and $exit -ne 0; $attempt++) {",
    // One string, passed as is: `_?=` comes last and unquoted even when the folder has spaces.
    "  $exit = (Start-Process -FilePath $copy -ArgumentList ('/S /currentuser --keep-shortcuts _?=' + $dir) -Wait -PassThru).ExitCode",
    "  'Uninstaller exit code: ' + $exit",
    "  if ($exit -ne 0) { Start-Sleep -Seconds 3 }",
    "}",
    "Remove-Item -LiteralPath $copy -Force -ErrorAction SilentlyContinue",
    "Stop-Transcript | Out-Null",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return ["/d", "/c", "start", '""', "/b", "powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded];
}

/**
 * Detects an installed OhMyGame Beta 6 desktop bundle on macOS or Windows.
 * On macOS, distinguishes Beta 6 from Electron 5.15 (same bundle ID and path) by checking for `Contents/MacOS/omg`.
 */
export function findInstalledBeta6(
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): InstalledBeta6 | undefined {
  if (platform === "darwin") {
    const candidates: string[] = [];
    if (env.OMG_APPS_DIR) candidates.push(path.join(env.OMG_APPS_DIR, "OhMyGame.app"));
    candidates.push("/Applications/OhMyGame.app", path.join(home, "Applications", "OhMyGame.app"));
    for (const appPath of candidates) {
      const omgPath = path.join(appPath, "Contents", "MacOS", "omg");
      if (existsSync(omgPath)) return { appPath, omgPath };
    }
    return undefined;
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    const candidates: InstalledBeta6[] = [
      {
        appPath: path.join(localAppData, "OhMyGame", "ohmygame-desktop.exe"),
        omgPath: path.join(localAppData, "OhMyGame", "bin", "omg.exe"),
      },
      {
        appPath: path.join(localAppData, "omg", "bin", "omg-desktop.exe"),
        omgPath: path.join(localAppData, "omg", "bin", "omg.exe"),
      },
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate.appPath) && existsSync(candidate.omgPath)) return candidate;
    }
    return undefined;
  }
  return undefined;
}

/** Walks up from `execPath` to locate the enclosing macOS `.app` bundle, ignoring dev-mode `Electron.app`. */
export function detectCurrentMacApp(execPath = process.execPath): string | undefined {
  let dir = path.dirname(execPath);
  while (true) {
    if (dir.endsWith(".app") && path.basename(dir).toLowerCase() !== "electron.app") return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Resolves where the staged macOS Beta 6 `.app` bundle should be moved on launch. */
export function resolveMacTargetApp(
  currentAppPath: string | undefined,
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.OMG_APPS_DIR) return path.join(env.OMG_APPS_DIR, "OhMyGame.app");
  if (currentAppPath && currentAppPath.endsWith(".app") && !currentAppPath.includes("/AppTranslocation/")) {
    try {
      accessSync(path.dirname(currentAppPath), constants.W_OK);
      return currentAppPath;
    } catch {
      // Parent directory is not writable (e.g. read-only mount or root-owned /Applications); install for this user.
    }
  }
  return path.join(home, "Applications", "OhMyGame.app");
}

interface StagedMacApp {
  dir: string;
  appPath: string;
  omgPath: string;
}

/**
 * The new OhMyGame (beta.6 on) is a separate program. This downloads, verifies and stages/installs it, then hands off
 * cleanly to it while keeping this app's data intact for migration.
 */
export class MoveOver {
  #state: MoveOverState;
  #listeners = new Set<(state: MoveOverState) => void>();
  #staged?: StagedMacApp;
  #opening = false;
  readonly #mirrors: readonly string[];
  readonly #arch: string;
  readonly #fetcher: typeof fetch;
  readonly #run: (command: string, args: string[], opts?: { timeoutMs?: number }) => Promise<void>;
  readonly #spawnDetached: (command: string, args: string[]) => void;
  readonly #currentAppPath?: string;
  readonly #stagingBase: string;
  readonly #quit: () => void;
  readonly #pid: number;
  readonly #execPath: string;
  readonly #freeSpaceBytes: (directory: string) => Promise<number | undefined>;

  constructor(
    private readonly home = os.homedir(),
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly env: NodeJS.ProcessEnv = process.env,
    options: MoveOverDesktopOptions = {},
  ) {
    const overrideMirror = this.env.OMG_DOWNLOAD_URL?.trim();
    this.#mirrors = options.mirrors ?? (overrideMirror ? [overrideMirror] : DEFAULT_MIRRORS);
    this.#arch = options.arch ?? process.arch;
    this.#fetcher = options.fetcher ?? defaultFetcher;
    this.#run = options.run ?? run;
    this.#spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
    this.#currentAppPath = options.currentAppPath ?? (this.platform === "darwin" ? detectCurrentMacApp() : undefined);
    this.#stagingBase = path.resolve(options.stagingBase ?? os.tmpdir());
    this.#quit = options.quit ?? (() => electron.app.quit());
    this.#pid = options.pid ?? process.pid;
    this.#execPath = options.execPath ?? process.execPath;
    this.#freeSpaceBytes = options.freeSpaceBytes ?? availableDiskBytes;

    if (!this.#supported()) {
      this.#state = { status: "unsupported" };
    } else {
      const detected = findInstalledBeta6(this.home, this.platform, this.env);
      this.#state = detected
        ? { status: "installed", appPath: detected.appPath, omgPath: detected.omgPath, staged: false }
        : { status: "ready" };
    }
  }

  state(): MoveOverState {
    return this.#state;
  }

  subscribe(listener: (state: MoveOverState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Path to the installed (or staged) Beta 6 desktop application, if present. */
  appPath(): string | undefined {
    return this.#detected()?.appPath;
  }

  /** Path to the installed (or staged) Beta 6 `omg` CLI binary, if present. */
  omgPath(): string | undefined {
    return this.#detected()?.omgPath;
  }

  installed(): boolean {
    return this.#detected() !== undefined;
  }

  /** Downloads, verifies SHA-256, and stages (macOS) or silently installs (Windows) OhMyGame Beta 6. */
  async install(): Promise<void> {
    if (this.#state.status === "installing" || this.#state.status === "unsupported") return;
    try {
      await this.#cleanupStaleStaging();
      await this.#ensureDiskSpace(MIN_INSTALL_FREE_BYTES);
      if (this.platform === "win32") await this.#installWindows();
      else await this.#installMac();
    } catch (cause) {
      this.#set({ status: "failed", message: cause instanceof Error ? cause.message : String(cause) });
    }
  }

  /**
   * Opens Beta 6 and quits this legacy app.
   * When a macOS staging install is ready, stops any staged engine and spawns a detached swap script that replaces the
   * target bundle atomically once this process exits, then opens the swapped app. On Windows, this app's per-user
   * install is uninstalled once it has exited (legacyWindowsUninstaller).
   */
  async open(setupAgents?: string[]): Promise<void> {
    if (this.#opening) return;
    const detected = this.#detected();
    if (!detected) return;
    const sanitizedSetup = Array.from(
      new Set((setupAgents ?? []).filter((agent): agent is string => typeof agent === "string" && VALID_SETUP_AGENT.test(agent))),
    );
    this.#opening = true;
    try {
      if (this.platform === "darwin" && this.#staged && existsSync(this.#staged.omgPath)) {
        const staged = this.#staged;
        await this.#run(staged.omgPath, ["stop", "--no-start"], { timeoutMs: 10_000 }).catch(() => {});
        const targetApp = resolveMacTargetApp(this.#currentAppPath, this.home, this.env);
        const binDir = this.env.OMG_BIN_DIR || path.join(this.home, ".local", "bin");
        this.#spawnDetached("/bin/sh", [
          "-c",
          MAC_SWAP_SCRIPT,
          "omg-swap",
          String(this.#pid),
          staged.appPath,
          targetApp,
          staged.dir,
          binDir,
          ...(sanitizedSetup.length > 0 ? [sanitizedSetup.join(" ")] : []),
        ]);
        this.#scheduleQuit(150);
        return;
      }
      if (this.platform === "win32") {
        this.#spawnDetached(detected.appPath, []);
        const uninstaller = legacyWindowsUninstaller(this.#execPath, detected, this.home, this.env);
        // In main.log: what a person who still sees the old app in Installed apps is asked for.
        console.info(uninstaller ? `move-over: uninstalling ${uninstaller} once this app quits` : `move-over: no per-user uninstaller beside ${this.#execPath}; the old app stays installed`);
        if (uninstaller) this.#spawnDetached("cmd.exe", windowsUninstallCommand(this.#pid, uninstaller));
      } else {
        this.#spawnDetached("/usr/bin/open", ["-n", detected.appPath]);
      }
      this.#scheduleQuit(300);
    } catch (cause) {
      this.#opening = false;
      throw cause;
    }
  }

  /** Stops any staged engine and removes its temp staging directory when quitting without handing off. */
  async dispose(): Promise<void> {
    if (this.#opening || !this.#staged) return;
    const staged = this.#staged;
    this.#staged = undefined;
    await this.#run(staged.omgPath, ["stop", "--no-start"], { timeoutMs: 5_000 }).catch(() => {});
    await rm(staged.dir, { recursive: true, force: true }).catch(() => {});
  }

  #scheduleQuit(delayMs: number): void {
    setTimeout(() => this.#quit(), delayMs);
    const reset = setTimeout(() => {
      this.#opening = false;
    }, 5_000);
    reset.unref?.();
  }

  async #installMac(): Promise<void> {
    const arch = this.#arch === "arm64" ? "arm64" : "x64";
    await mkdir(this.#stagingBase, { recursive: true });
    const stagingDir = await mkdtemp(path.join(this.#stagingBase, "ohmygame-upgrade-"));
    try {
      const { artifactPath } = await this.#downloadVerified(
        `omg-darwin-${arch}.version`,
        (version) => `OhMyGame-${version}-${arch}.app.tar.gz`,
        stagingDir,
      );
      this.#set({ status: "installing", phase: "installing" });
      await this.#run("/usr/bin/tar", ["-xzf", artifactPath, "-C", stagingDir]);
      await rm(artifactPath, { force: true });

      const appPath = path.join(stagingDir, "OhMyGame.app");
      const omgPath = path.join(appPath, "Contents", "MacOS", "omg");
      if (!existsSync(omgPath)) {
        throw new Error("The downloaded archive does not contain OhMyGame.app/Contents/MacOS/omg.");
      }
      const previous = this.#staged;
      this.#staged = { dir: stagingDir, appPath, omgPath };
      if (previous && previous.dir !== stagingDir) {
        await rm(previous.dir, { recursive: true, force: true }).catch(() => {});
      }
      this.#set({ status: "installed", appPath, omgPath, staged: true });
    } catch (cause) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw cause;
    }
  }

  async #installWindows(): Promise<void> {
    await mkdir(this.#stagingBase, { recursive: true });
    const workDir = await mkdtemp(path.join(this.#stagingBase, "ohmygame-upgrade-"));
    try {
      const { artifactPath } = await this.#downloadVerified(
        "omg-win32-x64.version",
        (version) => `OhMyGame-${version}-win-x64-setup.exe`,
        workDir,
      );
      this.#set({ status: "installing", phase: "installing" });
      await this.#run(artifactPath, ["/S"], { timeoutMs: 300_000 });
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    const detected = findInstalledBeta6(this.home, this.platform, this.env);
    if (!detected) {
      throw new Error("The installer finished, but the new OhMyGame was not found.");
    }
    this.#set({ status: "installed", appPath: detected.appPath, omgPath: detected.omgPath, staged: false });
  }

  async #downloadVerified(
    versionFile: string,
    artifactNameFor: (version: string) => string,
    workDir: string,
  ): Promise<{ version: string; artifactPath: string }> {
    let lastError: unknown;
    for (const mirror of this.#mirrors) {
      const base = mirror.replace(/\/+$/, "");
      let artifactPath: string | undefined;
      try {
        this.#set({ status: "installing", phase: "downloading" });
        const versionUrl = `${base}/${versionFile}`;
        const versionRes = await this.#fetcher(versionUrl);
        if (!versionRes.ok) throw new Error(`HTTP ${versionRes.status} fetching ${versionUrl}`);
        const version = (await versionRes.text()).trim();
        if (!isValidVersion(version)) throw new Error(`Invalid version in ${versionFile}.`);

        const artifactName = artifactNameFor(version);
        artifactPath = path.join(workDir, artifactName);
        await rm(artifactPath, { force: true });
        await downloadToFile(
          this.#fetcher,
          `${base}/${artifactName}`,
          artifactPath,
          (receivedBytes, totalBytes) => {
            this.#set({
              status: "installing",
              phase: "downloading",
              receivedBytes,
              ...(totalBytes !== undefined ? { totalBytes } : {}),
            });
          },
          (totalBytes) => this.#ensureDiskSpace(Math.max(Math.ceil(totalBytes * 2.5), MIN_INSTALL_FREE_BYTES)),
        );

        const shaUrl = `${base}/${artifactName}.sha256`;
        const shaRes = await this.#fetcher(shaUrl);
        if (!shaRes.ok) throw new Error(`HTTP ${shaRes.status} fetching ${shaUrl}`);
        const shaText = await shaRes.text();

        this.#set({ status: "installing", phase: "verifying" });
        const expected = parseSha256(shaText);
        if (!expected) throw new Error(`Invalid SHA-256 checksum for ${artifactName}.`);
        const actual = await fileSha256(artifactPath);
        if (actual !== expected) {
          throw new Error(`SHA-256 mismatch for ${artifactName} (expected ${expected}, got ${actual}).`);
        }
        return { version, artifactPath };
      } catch (cause) {
        if (artifactPath) await rm(artifactPath, { force: true }).catch(() => {});
        if (cause instanceof InsufficientDiskSpaceError) throw cause;
        lastError = cause;
      }
    }
    throw lastError ?? new Error("No download mirrors configured.");
  }

  async #cleanupStaleStaging(): Promise<void> {
    if (!existsSync(this.#stagingBase)) return;
    const entries = await readdir(this.#stagingBase, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("ohmygame-upgrade-")) continue;
      const candidate = path.join(this.#stagingBase, entry.name);
      if (this.#staged && candidate === this.#staged.dir) continue;
      await rm(candidate, { recursive: true, force: true }).catch(() => {});
    }
  }

  async #ensureDiskSpace(requiredBytes: number): Promise<void> {
    const freeBytes = await this.#freeSpaceBytes(this.#stagingBase);
    if (freeBytes !== undefined && freeBytes < requiredBytes) {
      const needMb = Math.ceil(requiredBytes / (1024 * 1024));
      const freeMb = Math.floor(freeBytes / (1024 * 1024));
      throw new InsufficientDiskSpaceError(
        `Not enough free disk space to download the update (${freeMb} MB available, need at least ${needMb} MB). Free some space and retry, or download manually — your existing data is untouched.`,
      );
    }
  }

  #detected(): InstalledBeta6 | undefined {
    if (this.#staged && existsSync(this.#staged.omgPath)) {
      return { appPath: this.#staged.appPath, omgPath: this.#staged.omgPath };
    }
    return findInstalledBeta6(this.home, this.platform, this.env);
  }

  // The new desktop app is built for macOS and Windows; on Linux it runs in the browser (`omg open`).
  #supported(): boolean {
    return this.platform === "darwin" || this.platform === "win32";
  }

  #set(state: MoveOverState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}

const defaultFetcher: typeof fetch = (input, init) => {
  if (typeof electron.net?.fetch === "function") {
    return electron.net.fetch(input instanceof URL ? input.toString() : (input as string | Request), init as RequestInit);
  }
  return globalThis.fetch(input, init);
};

function defaultSpawnDetached(command: string, args: string[]): void {
  const env = { ...process.env };
  delete env.OMG_DOWNLOAD_URL;
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, env });
  child.once("error", (cause) => console.warn(`move-over: could not start ${command}: ${cause.message}`));
  child.unref();
}

function isValidVersion(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(value) && !value.includes("..");
}

function parseSha256(text: string): string | undefined {
  const token = text.trim().split(/\s+/)[0]?.toLowerCase();
  return token && /^[0-9a-f]{64}$/.test(token) ? token : undefined;
}

const MIN_INSTALL_FREE_BYTES = 400 * 1024 * 1024;

class InsufficientDiskSpaceError extends Error {}

async function downloadToFile(
  fetcher: typeof fetch,
  url: string,
  destPath: string,
  onProgress?: (receivedBytes: number, totalBytes?: number) => void,
  onTotalBytes?: (totalBytes: number) => Promise<void>,
): Promise<void> {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
  const headerLength = Number(response.headers.get("content-length"));
  const totalBytes = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : undefined;
  if (totalBytes !== undefined && onTotalBytes) {
    await onTotalBytes(totalBytes);
  }
  if (response.body) {
    const output = createWriteStream(destPath);
    let writeError: Error | undefined;
    output.on("error", (error) => {
      writeError = error;
    });
    const reader = response.body.getReader();
    let receivedBytes = 0;
    let lastEmit = 0;
    onProgress?.(0, totalBytes);
    try {
      while (true) {
        if (writeError) throw writeError;
        const { done, value } = await reader.read();
        if (done) break;
        if (writeError) throw writeError;
        if (value && value.byteLength > 0) {
          receivedBytes += value.byteLength;
          const now = Date.now();
          if (onProgress && now - lastEmit >= 120) {
            lastEmit = now;
            onProgress(receivedBytes, totalBytes);
          }
          if (!output.write(value)) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = () => {
                output.off("error", onError);
                resolve();
              };
              const onError = (error: Error) => {
                output.off("drain", onDrain);
                reject(error);
              };
              output.once("drain", onDrain);
              output.once("error", onError);
            });
          }
        }
      }
      if (writeError) throw writeError;
      onProgress?.(receivedBytes, totalBytes ?? receivedBytes);
      await new Promise<void>((resolve, reject) => {
        output.once("error", reject);
        output.end(resolve);
      });
    } catch (cause) {
      output.destroy();
      await reader.cancel().catch(() => {});
      throw cause;
    }
    return;
  }
  const data = Buffer.from(await response.arrayBuffer());
  onProgress?.(data.byteLength, totalBytes ?? data.byteLength);
  await writeFile(destPath, data);
}

function fileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const input = createReadStream(filePath);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

/** Runs a command to its end; fails with the last lines it wrote to stderr. */
function run(command: string, args: string[], opts?: { timeoutMs?: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    let timedOut = false;
    const timer = opts?.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, opts.timeoutMs)
      : undefined;
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Command timed out after ${opts!.timeoutMs}ms.`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr.trim().split("\n").slice(-3).join("\n") || `The installer stopped with code ${code}.`));
      }
    });
  });
}
