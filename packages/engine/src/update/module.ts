// `omg update`: replaces the installed package with the newest from where install.sh downloads it (a URL or a
// folder), as install.sh does: omg-<os>-<arch>.tar.gz, its .sha256, and its .version (which `bun run package`
// writes). The download is checked and unpacked beside the install (`--download` stops there, as the sidebar's
// Update does while work goes on), then swapped in by renaming once nothing else runs, so a failure leaves the
// install as it was; then the engine stops and starts again from the new package. Windows won't rename a folder
// while a program in it runs (this engine's node.exe, the omg.exe waiting for the answer) but will rename the running
// file itself, so there a folder that won't move goes a file at a time, and what is still running stays in the old
// copy until the next update clears it. Running from the source repository there is nothing to replace. Signing the package is the maintainer's (it needs their certificate).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, createReadStream, createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Type } from "typebox";
import type { Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { ENGINE_VERSION } from "../core/version.ts";
import { netFetch, fetchErrorReason } from "../core/network.ts";
import { TAR, tarFailure, tarPath } from "../core/process.ts";
import { readStored, writeStored } from "../core/stored.ts";
import { verifyMinisignFile } from "./minisign.ts";
import { releaseNotesEntry } from "./notes.ts";
import { compareVersion, type UpdateActivityStatus, type UpdateChangedEvent, type UpdateCheckStatus } from "@omg/protocol";

/** Where packages come from without update.url: OhMyGame's mirror, then the latest GitHub release if it can't be reached. */
export const DEFAULT_DOWNLOADS = ["https://updates.ohmygame.ai/desktop/omg/latest", "https://github.com/WhiteTowerAI/ohmygame/releases/latest/download"];
const EXE = process.platform === "win32" ? ".exe" : "";
const UPDATE_PREFIX = ".omg-update-";
/** How often a running engine looks for a newer version. */
const CHECK_EVERY_MS = 2 * 60 * 60_000;
/** Minimum gap before a fresh engine startup re-queries the update server. */
const STARTUP_CHECK_COOLDOWN_MS = 30 * 60_000;
/** Short backoff retries when the initial startup background check fails while offline. */
const STARTUP_RETRY_DELAYS_MS = [2 * 60_000, 10 * 60_000] as const;
const METADATA_TIMEOUT_MS = 15_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
const VERSION_PATTERN = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function assertValidVersion(version: string, label: string): string {
  const trimmed = version.trim();
  if (!VERSION_PATTERN.test(trimmed) || trimmed.includes("..")) {
    throw new EngineError("failed", `${label} contains an invalid version.`);
  }
  return trimmed;
}

/** True when `root` is a self-contained macOS `OhMyGame.app` bundle. */
export function isMacApp(root: string | undefined): root is string {
  return Boolean(root && root.endsWith(".app") && existsSync(path.join(root, "Contents", "MacOS", "omg")) && existsSync(path.join(root, "Contents", "Resources", "omg")));
}

/** The package's folder (`bin/omg` + `lib/omg/`) or self-contained macOS `.app` bundle, when running from an install. */
export function installRoot(engineFolder = import.meta.dirname): string | undefined {
  let folder: string;
  try {
    folder = realpathSync(engineFolder);
  } catch {
    folder = path.resolve(engineFolder);
  }
  if (path.basename(folder) !== "engine") return undefined;
  const classic = path.resolve(folder, "../../..");
  if (existsSync(path.join(classic, "bin", `omg${EXE}`)) && existsSync(path.join(classic, "lib", "omg"))) return classic;
  const app = path.resolve(folder, "../../../..");
  if (process.platform === "darwin" && isMacApp(app)) return app;
  return undefined;
}

/** The installed package's version (VERSION file), else the engine's own. */
export function installedVersion(root: string | undefined): string {
  if (!root) return ENGINE_VERSION;
  const versionFile = isMacApp(root) ? path.join(root, "Contents", "Resources", "omg", "VERSION") : path.join(root, "lib", "omg", "VERSION");
  try {
    return readFileSync(versionFile, "utf8").trim() || ENGINE_VERSION;
  } catch {
    return ENGINE_VERSION;
  }
}

/** The embedded minisign public key for macOS `.app` update verification, if built with one. */
export function macUpdatePubkey(root: string | undefined): string | undefined {
  if (!isMacApp(root)) return undefined;
  try {
    return readFileSync(path.join(root, "Contents", "Resources", "omg", "update-pubkey"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export const packageName = () => `omg-${process.platform}-${process.arch === "x64" ? "x64" : process.arch}`;
/** Windows NSIS installer file name for `version`. */
export const setupName = (version: string) => `OhMyGame-${assertValidVersion(version, "The update version")}-win-x64-setup.exe`;
/** Whether `root` was installed by the Windows installer (has `uninstall.exe`), so updates go through it. */
export const bySetup = (root: string): boolean => process.platform === "win32" && existsSync(path.join(root, "uninstall.exe"));

/** Arguments for running Tauri's Windows NSIS installer silently from `omg update` (`/D=` must be last and unquoted; `/OMG_RESTART` avoids prefix-matching Tauri's `/R`). */
export function setupUpdateArgs(root: string, options: { afterPid?: number; restart?: boolean } = {}): string[] {
  return ["/S", "/UPDATE", "/NS", ...(options.afterPid ? [`/AFTER=${options.afterPid}`] : []), ...(options.restart ? ["/OMG_RESTART"] : []), `/D=${root}`];
}

export const macPlatformKey = () => (process.arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64");
const relaunchCli = (root: string) => (isMacApp(root) ? path.join(root, "Contents", "MacOS", "omg") : path.join(root, "bin", `omg${EXE}`));

export interface MacUpdatePlatform {
  /** Archive filename beside the manifest (used for mirror, GitHub Releases fallback, and local folders). */
  file?: string;
  /** Optional versioned archive URL (e.g. immutable R2 path). */
  url?: string;
  /** Expected SHA-256 hex digest of the archive. */
  sha256?: string;
  /** Minisign/Tauri signature binding the archive and its version. */
  signature?: string;
}

export interface MacUpdateManifest {
  version: string;
  platforms?: Record<string, MacUpdatePlatform>;
}

/**
 * Pre-flight check for a macOS `.app` bundle before downloading an update: rejects Gatekeeper AppTranslocation
 * mounts, mounted DMG disk images (with an `Applications` drop symlink, matching `apps/desktop/src/mac_install.rs`),
 * and read-only/unwritable parent directories so users fail fast instead of downloading tens of MB first.
 */
export function macAppUpdateProblem(
  root: string,
  options: { volumesRoot?: string; checkWritable?: (dir: string) => void } = {},
): { reason: "update_translocated" | "update_read_only"; message: string } | undefined {
  const resolved = path.resolve(root);
  if (resolved.split(path.sep).includes("AppTranslocation")) {
    return {
      reason: "update_translocated",
      message: "macOS is running OhMyGame from a temporary AppTranslocation path, so it can't update itself here. Quit OhMyGame, move OhMyGame.app into /Applications, open it from there, and update again.",
    };
  }
  const parent = path.dirname(resolved);
  const volumesRoot = path.resolve(options.volumesRoot ?? "/Volumes");
  if (parent === volumesRoot || parent.startsWith(`${volumesRoot}${path.sep}`)) {
    try {
      if (lstatSync(path.join(parent, "Applications")).isSymbolicLink()) {
        return {
          reason: "update_read_only",
          message: "OhMyGame is running from a mounted disk image (DMG), so it can't update itself here. Quit OhMyGame, drag OhMyGame.app into /Applications, open it from there, and update again.",
        };
      }
    } catch {
      // Writable external APFS volumes (e.g. /Volumes/MySSD/OhMyGame.app) have no DMG symlink; check writability below.
    }
  }
  const check = options.checkWritable ?? ((dir: string) => accessSync(dir, fsConstants.W_OK));
  try {
    check(parent);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "EROFS" || code === "EACCES" || code === "EPERM") {
      return {
        reason: "update_read_only",
        message: `macOS is running OhMyGame from a read-only or unwritable location (${parent}), so the update can't replace it. Quit OhMyGame, move OhMyGame.app into /Applications, open it from there, and update again.`,
      };
    }
  }
  return undefined;
}

/** True when `candidate` is a later version than `current`: numbers compared in order; a pre-release (`-…`) comes before its release. */
export function newer(candidate: string, current: string): boolean {
  return compareVersion(candidate, current) > 0;
}

/** This computer or the local network (where a maintainer serves a test build), the only places plain http is used. */
function nearby(host: string): boolean {
  if (["localhost", "[::1]"].includes(host)) return true;
  const [a = -1, b = -1] = host.split(".").map(Number);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; reset: () => void; clear: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const onAbort = () => controller.abort(signal!.reason);
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      expired = true;
      controller.abort(new DOMException(`Timed out after ${timeoutMs} ms`, "TimeoutError"));
    }, timeoutMs);
    timer.unref();
  };
  if (signal?.aborted) controller.abort(signal.reason);
  else {
    signal?.addEventListener("abort", onAbort, { once: true });
    reset();
  }
  return {
    signal: controller.signal,
    reset,
    clear: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
    timedOut: () => expired,
  };
}

/** A file from an exact URL over HTTPS (or http nearby). */
async function downloadUrl(url: string, signal?: AbortSignal): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol === "http:" && !nearby(parsed.hostname)) throw new EngineError("invalid_input", `Updates download over HTTPS, not ${parsed.origin}.`);
  const response = await netFetch(url, { ...(signal ? { signal } : {}), redirect: "follow" }).catch((cause: unknown) => {
    throw new EngineError("unavailable", `Couldn't reach ${parsed.origin}: ${fetchErrorReason(cause)}`);
  });
  if (response.url) {
    const finalUrl = new URL(response.url);
    if (finalUrl.protocol === "http:" && !nearby(finalUrl.hostname)) {
      await response.body?.cancel().catch(() => {});
      throw new EngineError("invalid_input", `Updates download over HTTPS, not ${finalUrl.origin}.`);
    }
  }
  if (!response.ok) throw new EngineError(response.status === 404 ? "not_found" : "unavailable", `${url} answered ${response.status}.`);
  return response;
}

/** A file from the download place over HTTPS (or http nearby). */
async function download(source: string, name: string, signal?: AbortSignal): Promise<Response> {
  return downloadUrl(`${source.replace(/\/+$/, "")}/${name}`, signal);
}

const isUrl = (source: string) => /^https?:\/\//.test(source);

function inFolder(source: string, name: string): string {
  const file = path.join(source, name);
  if (!existsSync(file)) throw new EngineError("not_found", `There is no ${name} in ${source}.`);
  return file;
}

async function streamResponse(
  response: Response,
  label: string,
  target: string,
  signal?: AbortSignal,
  onProgress?: (fraction: number | undefined) => void,
  onChunk?: () => void,
): Promise<void> {
  const total = Number(response.headers.get("content-length")) || 0;
  let received = 0;
  let notifiedUnknown = false;
  const counting = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      onChunk?.();
      received += chunk.length;
      if (total) onProgress?.(Math.min(received / total, 1));
      else if (!notifiedUnknown) {
        notifiedUnknown = true;
        onProgress?.(undefined);
      }
      done(null, chunk);
    },
  });
  if (!response.body) throw new EngineError("unavailable", `${label} sent no data.`);
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), counting, createWriteStream(target), ...(signal ? [{ signal }] : []));
}

/** Downloads an exact URL with connect and per-chunk stall timeouts. */
async function fetchUrlToFile(url: string, target: string, signal?: AbortSignal, onProgress?: (fraction: number | undefined) => void, timeoutMs = DOWNLOAD_STALL_TIMEOUT_MS): Promise<void> {
  const timeout = withTimeout(signal, timeoutMs);
  try {
    const response = await downloadUrl(url, timeout.signal);
    timeout.reset();
    await streamResponse(response, url, target, timeout.signal, onProgress, timeout.reset);
  } catch (cause) {
    if (signal?.aborted) throw cause;
    if (timeout.timedOut()) throw new EngineError("unavailable", `Timed out downloading from ${new URL(url).origin}.`);
    throw cause;
  } finally {
    timeout.clear();
  }
}

/** A file from the download place: fetched (saying how much of it has come, when its size is known), or read from a folder. */
async function fetchFile(source: string, name: string, target: string, signal?: AbortSignal, onProgress?: (fraction: number | undefined) => void, timeoutMs = DOWNLOAD_STALL_TIMEOUT_MS): Promise<void> {
  if (!isUrl(source)) return copyFile(inFolder(source, name), target);
  await fetchUrlToFile(`${source.replace(/\/+$/, "")}/${name}`, target, signal, onProgress, timeoutMs);
}

/** A small text file from the download place, kept in memory: nothing is left behind if the engine stops meanwhile. */
async function readText(source: string, name: string, signal?: AbortSignal, timeoutMs = METADATA_TIMEOUT_MS): Promise<string> {
  if (!isUrl(source)) return readFileSync(inFolder(source, name), "utf8").trim();
  const timeout = withTimeout(signal, timeoutMs);
  try {
    return (await (await download(source, name, timeout.signal)).text()).trim();
  } catch (cause) {
    if (signal?.aborted) throw cause;
    if (timeout.timedOut()) throw new EngineError("unavailable", `Timed out reaching ${new URL(source).origin}.`);
    throw cause;
  } finally {
    timeout.clear();
  }
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

function untar(archive: string, folder: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(TAR, ["-xzf", tarPath(folder, archive)], { cwd: folder, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => (errors += String(chunk)));
    const fail = (why: string) => reject(new EngineError("failed", `The download couldn't be unpacked: ${why}`));
    child.once("error", (error) => fail(tarFailure({ error, status: null })));
    child.once("close", (code, signal) => (code === 0 ? resolve() : fail(tarFailure({ status: code, signal, stderr: errors }))));
  });
}

function verifyCodesign(app: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("codesign", ["--verify", "--deep", "--strict", app], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => (errors += String(chunk)));
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new EngineError("failed", `The downloaded app failed code signature verification: ${errors.trim() || `codesign exited ${code}`}. Nothing was changed.`))));
  });
}

async function readMacManifest(source: string, signal?: AbortSignal, timeoutMs = METADATA_TIMEOUT_MS): Promise<{ version: string; entry: MacUpdatePlatform; file: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readText(source, "macos-update.json", signal, timeoutMs));
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw new EngineError("failed", "The macOS update manifest is invalid.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new EngineError("failed", "The macOS update manifest is invalid.");
  }
  const manifest = parsed as MacUpdateManifest;
  const rawVersion = typeof manifest.version === "string" ? manifest.version.trim() : "";
  const key = macPlatformKey();
  const entry = manifest.platforms?.[key];
  let file = typeof entry?.file === "string" ? entry.file.trim() : "";
  if (!file && typeof entry?.url === "string") {
    try {
      file = path.posix.basename(new URL(entry.url).pathname);
    } catch {
      throw new EngineError("failed", "The macOS update manifest contains an invalid URL.");
    }
  }
  if (!rawVersion || !entry || !file) throw new EngineError("not_found", `No macOS update for ${key} in ${source}.`);
  const version = assertValidVersion(rawVersion, "The macOS update manifest");
  if (file === "." || file === ".." || /[\\/]/.test(file) || path.basename(file) !== file) {
    throw new EngineError("failed", "The macOS update manifest contains an invalid file name.");
  }
  return { version, entry, file };
}

/** The newest version for this computer's package, from the first of `sources` that answers, and that place. */
export async function newest(sources: string[], signal?: AbortSignal, options: { macApp?: boolean; timeoutMs?: number } = {}): Promise<{ version: string; source: string }> {
  let failure: unknown;
  const timeoutMs = options.timeoutMs ?? METADATA_TIMEOUT_MS;
  for (const source of sources) {
    try {
      const version = options.macApp
        ? (await readMacManifest(source, signal, timeoutMs)).version
        : assertValidVersion(await readText(source, `${packageName()}.version`, signal, timeoutMs), `${packageName()}.version`);
      return { version, source };
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof EngineError && (cause.code === "invalid_input" || cause.reason === "disk_full" || cause.reason === "permission_denied")) throw cause;
      failure = cause;
    }
  }
  throw failure;
}

/** A package downloaded, checked and unpacked beside the install, waiting to be put in its place. */
export interface Staged {
  version: string;
  /** The work folder beside the install; the package is `folder`/unpacked/<name> (or `OhMyGame.app`). */
  folder: string;
  /** The source URL/path it was downloaded from, when recorded. */
  source?: string;
}

const SOCKET_SYSCALLS = new Set(["connect", "bind", "listen", "accept", "socket"]);

/** Translates disk-full (`ENOSPC`) and permission (`EACCES`/`EPERM`/`EROFS`) errors during update download or install into clear, actionable `EngineError`s. */
export function describeUpdateFsError(cause: unknown, targetDir: string, phase: "download" | "install"): EngineError | undefined {
  if (cause instanceof EngineError) {
    if (cause.code !== "failed" || cause.reason) return undefined;
    if (/\b(?:ENOSPC|No space left on device|not enough space)\b/i.test(cause.message)) {
      return new EngineError("failed", `Not enough disk space in ${targetDir} to ${phase} the update. Free some disk space and try again.`, {
        reason: "disk_full",
        retryable: false,
      });
    }
    if (/\b(?:EACCES|EPERM|EROFS|Permission denied|Operation not permitted)\b/i.test(cause.message)) {
      return new EngineError(
        "failed",
        `Permission denied while trying to ${phase} the update in ${targetDir}. Check folder permissions or move OhMyGame to a writable location and try again.`,
        { reason: "permission_denied", retryable: false },
      );
    }
    return undefined;
  }
  const err = cause as (NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }) | undefined;
  const syscall = err?.syscall ?? err?.cause?.syscall;
  if (syscall && SOCKET_SYSCALLS.has(syscall)) return undefined;
  const code = err?.code ?? err?.cause?.code;
  const message = cause instanceof Error ? cause.message : String(cause);
  if (code === "ENOSPC" || /\b(?:ENOSPC|No space left on device|not enough space)\b/i.test(message)) {
    return new EngineError("failed", `Not enough disk space in ${targetDir} to ${phase} the update. Free some disk space and try again.`, {
      reason: "disk_full",
      retryable: false,
    });
  }
  if (code === "EACCES" || code === "EPERM" || code === "EROFS" || /\b(?:EACCES|EPERM|EROFS|Permission denied|Operation not permitted)\b/i.test(message)) {
    return new EngineError(
      "failed",
      `Permission denied while trying to ${phase} the update in ${targetDir}. Check folder permissions or move OhMyGame to a writable location and try again.`,
      { reason: "permission_denied", retryable: false },
    );
  }
  return undefined;
}

async function stageFromSource(
  root: string,
  parent: string,
  source: string,
  signal?: AbortSignal,
  onProgress?: (fraction: number | undefined) => void,
  options: { verifyCodesign?: boolean; timeoutMs?: number; onPhase?: (phase: "downloading" | "verifying", version: string) => void } = {},
): Promise<Staged> {
  const macApp = isMacApp(root);
  const name = packageName();
  const fromSetup = bySetup(root);
  const metadataTimeoutMs = options.timeoutMs ?? METADATA_TIMEOUT_MS;
  const downloadTimeoutMs = options.timeoutMs ?? DOWNLOAD_STALL_TIMEOUT_MS;
  let folder: string;
  try {
    folder = await mkdtemp(path.join(parent, UPDATE_PREFIX));
  } catch (cause) {
    throw describeUpdateFsError(cause, parent, "download") ?? cause;
  }
  try {
    let version: string;
    const unpacked = path.join(folder, "unpacked");
    if (macApp) {
      const manifest = await readMacManifest(source, signal, metadataTimeoutMs);
      version = manifest.version;
      options.onPhase?.("downloading", version);
      const archive = path.join(folder, "update.app.tar.gz");
      // Prefer an immutable same-origin versioned URL when the manifest gives one (R2), otherwise download from the
      // answering source directly (GitHub Releases fallback or local test server/folder).
      let downloaded = false;
      if (isUrl(source) && manifest.entry.url) {
        try {
          if (new URL(manifest.entry.url).origin === new URL(source).origin) {
            await fetchUrlToFile(manifest.entry.url, archive, signal, onProgress, downloadTimeoutMs);
            downloaded = true;
          }
        } catch (cause) {
          signal?.throwIfAborted();
          // Fall back to the archive alongside the manifest on the same source.
          if (cause instanceof EngineError && cause.code === "invalid_input") throw cause;
        }
      }
      if (!downloaded) await fetchFile(source, manifest.file, archive, signal, onProgress, downloadTimeoutMs);

      options.onPhase?.("verifying", version);
      const expectedSha =
        manifest.entry.sha256?.trim().toLowerCase() ||
        (await readText(source, `${manifest.file}.sha256`, signal, metadataTimeoutMs)
          .then((text) => text.split(/\s+/)[0]?.toLowerCase())
          .catch(() => undefined));
      const pubkey = macUpdatePubkey(root);
      if (!expectedSha && !pubkey) {
        throw new EngineError("failed", "The macOS update has neither a SHA-256 checksum nor a signing key. Nothing was changed.");
      }
      if (expectedSha && (await sha256(archive)) !== expectedSha) {
        throw new EngineError("failed", "The download is damaged (its SHA-256 doesn't match). Nothing was changed.");
      }
      if (pubkey) {
        const signature = manifest.entry.signature?.trim();
        if (!signature) throw new EngineError("failed", "The macOS update is missing its signature. Nothing was changed.");
        try {
          await verifyMinisignFile(archive, signature, pubkey, version);
        } catch (cause) {
          throw new EngineError("failed", cause instanceof Error ? cause.message : String(cause));
        }
      }
      await mkdir(unpacked);
      await untar(archive, unpacked);
      await rm(archive, { force: true });
      const bundle = path.join(unpacked, "OhMyGame.app");
      if (!existsSync(path.join(bundle, "Contents", "MacOS", "omg")) || !existsSync(path.join(bundle, "Contents", "MacOS", "ohmygame-desktop"))) {
        throw new EngineError("failed", "The download has no valid OhMyGame.app bundle. Nothing was changed.");
      }
      if (process.platform === "darwin" && options.verifyCodesign !== false) await verifyCodesign(bundle);
    } else {
      version = assertValidVersion(await readText(source, `${name}.version`, signal, metadataTimeoutMs), `${name}.version`);
      options.onPhase?.("downloading", version);
      const artifact = fromSetup ? setupName(version) : `${name}.tar.gz`;
      const file = path.join(folder, fromSetup ? "setup.exe" : artifact);
      await fetchFile(source, artifact, file, signal, onProgress, downloadTimeoutMs);
      options.onPhase?.("verifying", version);
      const expected = (await readText(source, `${artifact}.sha256`, signal, metadataTimeoutMs)).split(/\s+/)[0]?.toLowerCase();
      if (!expected || !/^[0-9a-f]{64}$/.test(expected) || (await sha256(file)) !== expected) {
        throw new EngineError("failed", "The download is damaged (its SHA-256 doesn't match). Nothing was changed.");
      }
      if (!fromSetup) {
        await mkdir(unpacked);
        await untar(file, unpacked);
        await rm(file, { force: true });
        if (!existsSync(path.join(unpacked, name, "bin", `omg${EXE}`))) throw new EngineError("failed", `The download has no bin/omg${EXE}. Nothing was changed.`);
      }
    }
    signal?.throwIfAborted();
    // Last, so a folder with it is a whole download: `findStaged` picks it up after the engine starts again.
    await writeFile(path.join(folder, "source"), `${source}\n`);
    await writeFile(path.join(folder, "version"), `${version}\n`);
    return { version, folder, source };
  } catch (cause) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw describeUpdateFsError(cause, parent, "download") ?? cause;
  }
}

/** Downloads and checks the package and stages it beside `root` (unpacked for archives, or `setup.exe` for Windows installer copies); nothing in `root` changes. When multiple `sources` are given, each source is tried end-to-end (version, archive, checksum together) so failover never mixes artifacts across sources. */
export async function stageUpdate(
  root: string,
  source: string | readonly string[],
  signal?: AbortSignal,
  onProgress?: (fraction: number | undefined) => void,
  options: { verifyCodesign?: boolean; timeoutMs?: number; onPhase?: (phase: "downloading" | "verifying", version: string) => void } = {},
): Promise<Staged> {
  const candidates = typeof source === "string" ? [source] : [...source];
  if (!candidates.length) throw new EngineError("invalid_input", "No update source configured.");
  if (isMacApp(root)) {
    const problem = macAppUpdateProblem(root);
    if (problem) throw new EngineError("invalid_input", problem.message, { reason: problem.reason });
  }
  // Beside `root` (outside `$INSTDIR` for NSIS too), so swaps stay on the same disk (including APFS external volumes on macOS) and each install/test stays isolated.
  const parent = path.dirname(root);
  let failure: unknown;
  for (const candidate of candidates) {
    try {
      const ready = await stageFromSource(root, parent, candidate, signal, onProgress, options);
      // Sweep earlier staged updates only after the new one succeeds so a failed download never destroys a working staged update.
      for (const entry of await readdir(parent)) {
        const other = path.join(parent, entry);
        if (entry.startsWith(UPDATE_PREFIX) && other !== ready.folder) await rm(other, { recursive: true, force: true }).catch(() => {});
      }
      return ready;
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof EngineError && (cause.code === "invalid_input" || cause.reason === "disk_full" || cause.reason === "permission_denied")) throw cause;
      failure = cause;
    }
  }
  throw failure;
}

const stagedRoot = (root: string, folder: string) => (isMacApp(root) ? path.join(folder, "unpacked", "OhMyGame.app") : path.join(folder, "unpacked", packageName()));
const stagedReady = (root: string, folder: string) =>
  bySetup(root)
    ? existsSync(path.join(folder, "setup.exe"))
    : isMacApp(root)
      ? existsSync(path.join(stagedRoot(root, folder), "Contents", "MacOS", "omg")) && existsSync(path.join(stagedRoot(root, folder), "Contents", "MacOS", "ohmygame-desktop"))
      : existsSync(path.join(stagedRoot(root, folder), "bin", `omg${EXE}`));

/** A whole download an earlier engine left beside `root`, to put in place without downloading it again. */
export function findStaged(root: string): Staged | undefined {
  const parent = path.dirname(root);
  if (!existsSync(parent)) return undefined;
  for (const entry of readdirSync(parent)) {
    if (!entry.startsWith(UPDATE_PREFIX)) continue;
    const folder = path.join(parent, entry);
    try {
      const version = readFileSync(path.join(folder, "version"), "utf8").trim();
      let source: string | undefined;
      try {
        source = readFileSync(path.join(folder, "source"), "utf8").trim() || undefined;
      } catch {
        // Older staged folder without source metadata.
      }
      if (version && stagedReady(root, folder)) return { version, folder, ...(source ? { source } : {}) };
    } catch {
      // Not a whole download.
    }
  }
  return undefined;
}

/** Puts a staged package in `root`'s place (or launches the Windows installer for installer-managed copies). Returns the version installed. */
export async function installStaged(root: string, staged: Staged, options: { afterPid?: number; restart?: boolean; home?: string } = {}): Promise<string> {
  if (bySetup(root)) {
    const setup = path.join(staged.folder, "setup.exe");
    if (!existsSync(setup)) throw new EngineError("failed", "The downloaded update is gone; download it again.");
    const env = options.home ? { ...process.env, OMG_HOME: options.home } : process.env;
    try {
      await new Promise<void>((resolve, reject) => {
        // `windowsVerbatimArguments` keeps NSIS's trailing `/D=<root>` unquoted even when `root` contains spaces.
        const child = spawn(setup, setupUpdateArgs(root, options), { detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true, env });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    } catch (cause) {
      throw describeUpdateFsError(cause, root, "install") ?? cause;
    }
    return staged.version;
  }
  const fresh = stagedRoot(root, staged.folder);
  if (!stagedReady(root, staged.folder)) throw new EngineError("failed", "The downloaded update is gone; download it again.");
  let keepBackup = false;
  try {
    const old = path.join(staged.folder, "old");
    try {
      await move(root, old);
    } catch (cause) {
      keepBackup = true;
      throw describeUpdateFsError(cause, root, "install") ?? cause;
    }
    try {
      await move(fresh, root);
    } catch (cause) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
      try {
        await move(old, root);
      } catch {
        keepBackup = true;
      }
      throw describeUpdateFsError(cause, root, "install") ?? cause;
    }
    return staged.version;
  } finally {
    // Keep the staging folder when a rollback failed so the prior install in `old` isn't lost.
    if (!keepBackup) await rm(staged.folder, { recursive: true, force: true }).catch(() => {});
  }
}

/** Downloads and checks the package, then puts it in `root`'s place. Nothing in `root` changes until the new package is whole. */
export async function applyUpdate(root: string, source: string | readonly string[], signal?: AbortSignal, options: { verifyCodesign?: boolean; timeoutMs?: number } = {}): Promise<string> {
  return installStaged(root, await stageUpdate(root, source, signal, undefined, options));
}

/** Renames `from` to `to`; on Windows, a folder a running program keeps from moving goes one entry at a time. */
async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
    return;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? "";
    if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code) || !(await stat(from)).isDirectory()) throw cause;
  }
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from)) await move(path.join(from, entry), path.join(to, entry));
  // Some program's working folder can't go; empty, it is in nobody's way.
  await rmdir(from).catch(() => {});
}

/** `omg update`, and periodic checks for a newer version while an installed engine runs. */
export function updateEntries(options: {
  config: Config;
  root: string | undefined;
  home?: string;
  stop: () => void;
  log: (message: string) => void;
  /** How many calls other than `self` are running: the update waits for them before it swaps the package. */
  others: (self: string | undefined) => number;
  /** Asks for the new package's `omg` to be run once the engine has stopped, which starts it again. */
  relaunch: (omg: string) => void;
  /** Refuses new calls while set (`Jobs.refuse`): nothing starts while the package is swapped. */
  hold: (message: string | undefined) => void;
  /** Tells frontends what there is to offer (`update.changed`). */
  changed: (event: UpdateChangedEvent) => void;
  /** Test hook: skip `codesign --verify` when testing fake non-Mach-O `.app` bundles. */
  verifyCodesign?: boolean;
  /** Test hook: override backoff delays (ms) for transient startup offline update-check retries. */
  startupRetryDelaysMs?: readonly number[];
}): {
  entries: Entry[];
  available: () => string | undefined;
  downloaded: () => string | undefined;
  check: () => UpdateCheckStatus;
  activity: () => UpdateActivityStatus | undefined;
  installOnExit(): Promise<void>;
  stop(): void;
} {
  const { config, root } = options;
  const macApp = isMacApp(root);
  const current = installedVersion(root);
  const sources = () => {
    const chosen = config.get("update.url").value;
    return chosen ? [chosen] : DEFAULT_DOWNLOADS;
  };
  const orderedSources = (preferred?: string): string[] => {
    const all = sources();
    return preferred && all.includes(preferred) ? [preferred, ...all.filter((each) => each !== preferred)] : all;
  };
  const checkFile = options.home ? path.join(options.home, "update-check.json") : undefined;
  type CheckState = { checkedAt: number; source?: string; available?: string };
  const readCheckState = () =>
    checkFile
      ? readStored<CheckState | undefined>(checkFile, undefined, (value) =>
          value.version === 1 &&
          typeof value.checkedAt === "number" &&
          Number.isFinite(value.checkedAt) &&
          (value.source === undefined || typeof value.source === "string") &&
          (value.available === undefined || typeof value.available === "string")
            ? {
                checkedAt: value.checkedAt,
                ...(value.source ? { source: value.source } : {}),
                ...(value.available ? { available: value.available } : {}),
              }
            : undefined,
        )
      : { value: undefined };
  const saveCheckState = (state: CheckState) => {
    if (!checkFile) return;
    try {
      if (readCheckState().unreadable) return;
      writeStored(checkFile, { version: 1, ...state });
    } catch {
      // Non-fatal: worst case the next restart checks again.
    }
  };
  let available: string | undefined;
  let foundSource: string | undefined;
  const savedAtStart = root && !process.env.OMG_NO_UPDATE_CHECK ? readCheckState().value : undefined;
  let lastCheckedAt: number | undefined = savedAtStart?.checkedAt;
  let checkStatus: UpdateCheckStatus = !root
    ? { state: "source" }
    : process.env.OMG_NO_UPDATE_CHECK
      ? { state: "disabled" }
      : savedAtStart
        ? { state: "checked", checkedAt: savedAtStart.checkedAt }
        : { state: "unknown" };
  let activity: UpdateActivityStatus | undefined;
  // A download an earlier run of the engine made and didn't put in place; once applied, reclaim it.
  let staged = root ? findStaged(root) : undefined;
  if (staged && !newer(staged.version, current)) {
    void rm(staged.folder, { recursive: true, force: true }).catch(() => {});
    staged = undefined;
  }
  let installing = false;
  let autoDownload: AbortController | undefined;
  let autoPromise: Promise<void> | undefined;
  const stopAutoDownload = async () => {
    const controller = autoDownload;
    const running = autoPromise;
    controller?.abort();
    if (running) await running.catch(() => {});
  };
  /** A staged download is only offered as ready while it is on disk, from an active source, newer than current, and not superseded by a newer release. */
  const usableStaged = (nextAvailable: string | undefined, nextStaged: Staged | undefined): Staged | undefined => {
    if (!nextStaged || !existsSync(nextStaged.folder)) return undefined;
    if (!newer(nextStaged.version, current)) return undefined;
    if (nextStaged.source && !sources().includes(nextStaged.source)) return undefined;
    if (nextAvailable && newer(nextAvailable, nextStaged.version)) return undefined;
    return nextStaged;
  };
  const effectiveDownloaded = (nextAvailable: string | undefined, nextStaged: Staged | undefined): string | undefined => usableStaged(nextAvailable, nextStaged)?.version;
  const emitChanged = () => {
    const downloaded = effectiveDownloaded(available, staged);
    options.changed({ ...(available ? { available } : {}), ...(downloaded ? { downloaded } : {}) });
  };
  const setCheckStatus = (next: UpdateCheckStatus): boolean => {
    const changed = next.state !== checkStatus.state || next.checkedAt !== checkStatus.checkedAt || next.reason !== checkStatus.reason;
    checkStatus = next;
    return changed;
  };
  const setActivity = (next: UpdateActivityStatus | undefined, notify = false) => {
    const changed =
      next?.phase !== activity?.phase ||
      next?.targetVersion !== activity?.targetVersion ||
      next?.fraction !== activity?.fraction ||
      next?.waitingFor !== activity?.waitingFor;
    activity = next;
    if (notify && changed) emitChanged();
  };
  const offer = (next: { available: string | undefined; staged: Staged | undefined }, forceNotify = false) => {
    const beforeDownloaded = effectiveDownloaded(available, staged);
    const afterDownloaded = effectiveDownloaded(next.available, next.staged);
    const changed = next.available !== available || afterDownloaded !== beforeDownloaded;
    available = next.available;
    staged = next.staged;
    if (changed || forceNotify) emitChanged();
  };
  const stageInBackground = () => {
    if (!root || config.get("update.auto").value !== "on" || !available || !foundSource || installing || autoDownload) return;
    if (staged?.version === available && staged.source === foundSource && existsSync(staged.folder)) return;
    const candidates = orderedSources(foundSource);
    const targetVersion = available;
    const controller = new AbortController();
    autoDownload = controller;
    let lastReportedPct = -1;
    setActivity({ phase: "downloading", targetVersion }, true);
    const work = stageUpdate(
      root,
      candidates,
      controller.signal,
      (fraction) => {
        if (controller.signal.aborted) return;
        if (fraction === undefined) {
          if (activity?.fraction !== undefined) setActivity({ phase: "downloading", targetVersion }, true);
          return;
        }
        const pct = Math.floor(fraction * 100);
        if (pct >= lastReportedPct + 5 || pct === 100) {
          lastReportedPct = pct;
          setActivity({ phase: "downloading", targetVersion, fraction: pct / 100 }, true);
        }
      },
      {
        ...(options.verifyCodesign === false ? { verifyCodesign: false } : {}),
        onPhase: (phase, version) => {
          if (!controller.signal.aborted) setActivity({ phase, targetVersion: version }, true);
        },
      },
    )
      .then((ready) => {
        if (controller.signal.aborted || config.get("update.auto").value !== "on" || !newer(ready.version, current) || (ready.source && !sources().includes(ready.source))) {
          void rm(ready.folder, { recursive: true, force: true }).catch(() => {});
          return;
        }
        if (ready.source) foundSource = ready.source;
        setActivity(undefined, false);
        offer({ available: ready.version, staged: ready });
      })
      .catch((cause) => {
        if (!controller.signal.aborted) options.log(`auto-update download: ${cause instanceof Error ? cause.message : String(cause)}`);
      })
      .finally(() => {
        if (autoDownload === controller) {
          autoDownload = undefined;
          autoPromise = undefined;
          if (!installing && activity) setActivity(undefined, true);
        }
      });
    autoPromise = work;
  };
  const retryDelays = options.startupRetryDelaysMs ?? STARTUP_RETRY_DELAYS_MS;
  let stopped = false;
  const checkAbort = new AbortController();
  let delayTimer: NodeJS.Timeout | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  const clearRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const isTransientCheckError = (cause: unknown): boolean => (cause instanceof EngineError ? cause.code === "unavailable" && cause.retryable : true);
  const look = async (startupRetryIndex?: number) => {
    if (stopped) return;
    setCheckStatus({ state: "checking", ...(lastCheckedAt ? { checkedAt: lastCheckedAt } : {}) });
    try {
      const found = await newest(sources(), checkAbort.signal, { macApp });
      if (stopped) return;
      clearRetry();
      foundSource = found.source;
      const checkedAt = Date.now();
      lastCheckedAt = checkedAt;
      const later = newer(found.version, current);
      saveCheckState({ checkedAt, source: found.source, ...(later ? { available: found.version } : {}) });
      const checkChanged = setCheckStatus({ state: "checked", checkedAt });
      offer({ available: later ? found.version : undefined, staged }, checkChanged);
      stageInBackground();
    } catch (cause) {
      if (stopped || checkAbort.signal.aborted) return;
      const reason = cause instanceof EngineError ? (cause.reason ?? cause.code) : "unavailable";
      if (setCheckStatus({ state: "failed", ...(lastCheckedAt ? { checkedAt: lastCheckedAt } : {}), reason })) emitChanged();
      options.log(`update check: ${cause instanceof Error ? cause.message : String(cause)}`);
      if (startupRetryIndex !== undefined && startupRetryIndex < retryDelays.length && isTransientCheckError(cause)) {
        clearRetry();
        const waitMs = retryDelays[startupRetryIndex]!;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          if (!stopped) void look(startupRetryIndex + 1);
        }, waitMs);
        retryTimer.unref();
      }
    }
  };
  config.onChange((key) => {
    if (key === "update.auto") {
      if (config.get("update.auto").value === "on") stageInBackground();
      else autoDownload?.abort();
    } else if (key === "update.url") {
      clearRetry();
      foundSource = undefined;
      autoDownload?.abort();
      if (staged && (!staged.source || !sources().includes(staged.source))) {
        const old = staged.folder;
        offer({ available: undefined, staged: undefined });
        void rm(old, { recursive: true, force: true }).catch(() => {});
      }
    }
  });
  // Only installed engines look by themselves: a source checkout updates with git.
  const scheduleInterval = () => {
    timer = setInterval(() => void look(), CHECK_EVERY_MS);
    timer.unref();
  };
  if (root && !process.env.OMG_NO_UPDATE_CHECK) {
    const saved = savedAtStart;
    const elapsed = saved ? Date.now() - saved.checkedAt : Infinity;
    const recent = elapsed >= 0 && elapsed < STARTUP_CHECK_COOLDOWN_MS && (!saved?.source || sources().includes(saved.source));
    if (recent) {
      if (saved?.source) foundSource = saved.source;
      if (saved?.available && newer(saved.available, current)) {
        available = saved.available;
        stageInBackground();
      }
      delayTimer = setTimeout(() => {
        delayTimer = undefined;
        void look();
        scheduleInterval();
      }, CHECK_EVERY_MS - elapsed);
      delayTimer.unref();
    } else {
      void look(0);
      scheduleInterval();
    }
  }
  const entry = defineEntry({
    name: "update",
    command: ["update"],
    agents: false,
    localOnly: true,
    summary: "Update omg to the newest version",
    description: `Downloads the newest package for this computer from where install.sh does (the update.url setting; OhMyGame's mirror, else the latest GitHub release, by default), checks its SHA-256 and puts it in place of this one once nothing else is running (it waits for chats and generations to finish); the engine then starts again with it. --download only downloads it, to put in place later. --check only says whether there is one. --expected-version pins the target version so a newer release does not silently replace what you chose. Your games and settings stay as they are.`,
    risk: "write",
    scope: "global",
    input: Type.Object({
      check: Type.Boolean({ default: false, description: "Only say whether a newer version is there" }),
      download: Type.Boolean({ default: false, description: "Only download it, to put in place later" }),
      expectedVersion: Type.Optional(Type.String({ maxLength: 80, description: "Only download or install this exact version" })),
    }),
    async run(input, context) {
      const install = !input.check && !input.download;
      const expected = input.expectedVersion ? assertValidVersion(input.expectedVersion, "expectedVersion") : undefined;
      const pinnedStaged =
        install && expected && staged && staged.version === expected && existsSync(staged.folder) && (!staged.source || sources().includes(staged.source)) && newer(staged.version, current)
          ? staged
          : undefined;
      let found: { version: string; source: string } | undefined;
      if (!pinnedStaged) {
        if (root) setCheckStatus({ state: "checking", ...(lastCheckedAt ? { checkedAt: lastCheckedAt } : {}) });
        try {
          found = await newest(sources(), context.signal, { macApp });
        } catch (cause) {
          if (root) {
            const reason = cause instanceof EngineError ? (cause.reason ?? cause.code) : "unavailable";
            setCheckStatus({ state: "failed", ...(lastCheckedAt ? { checkedAt: lastCheckedAt } : {}), reason });
          }
          // Offline, with a whole download here: that goes in place.
          if (!install || !root || !staged || !existsSync(staged.folder)) throw cause;
        }
      }
      const latest = pinnedStaged?.version ?? found?.version ?? staged!.version;
      const later = newer(latest, current);
      if (found) {
        clearRetry();
        foundSource = found.source;
        const checkedAt = Date.now();
        lastCheckedAt = checkedAt;
        saveCheckState({ checkedAt, source: found.source, ...(later ? { available: found.version } : {}) });
        if (root) setCheckStatus({ state: "checked", checkedAt });
      }
      if (!pinnedStaged) offer({ available: later ? latest : undefined, staged });
      if (input.check || !later) {
        if (input.check && later) stageInBackground();
        const readyVersion = effectiveDownloaded(available, staged);
        const text = later ? `omg ${latest} is available (this is ${current}). \`omg update\` installs it.` : `omg ${current} is the newest version.`;
        return { text, data: { current, latest, available: later, installed: Boolean(root), ...(readyVersion ? { downloaded: readyVersion } : {}) } };
      }
      if (expected && latest !== expected) {
        throw new EngineError("conflict", `Expected omg ${expected}, but the update source offers ${latest}. Check for updates again to confirm.`, { reason: "version_changed" });
      }
      if (!root) throw new EngineError("invalid_input", `omg ${latest} is available, but this engine runs from the source repository; update that with git, or install the package with install.sh.`);
      if (macApp) {
        const problem = macAppUpdateProblem(root);
        if (problem) throw new EngineError("invalid_input", problem.message, { reason: problem.reason });
      }
      if (installing) throw new EngineError("conflict", "OhMyGame is already being updated.");
      installing = true;
      try {
        await stopAutoDownload();
        if (!pinnedStaged && found && (staged?.version !== latest || (staged.source && staged.source !== found.source) || !existsSync(staged.folder))) {
          offer({ available, staged: undefined });
          let shown = -1;
          setActivity({ phase: "downloading", targetVersion: latest }, false);
          context.progress(`Downloading omg ${latest}`);
          const downloaded = await stageUpdate(
            root,
            orderedSources(found.source),
            context.signal,
            (fraction) => {
              if (fraction === undefined) {
                setActivity({ phase: "downloading", targetVersion: latest }, false);
                return;
              }
              const percent = Math.floor(fraction * 100);
              if (percent !== shown) {
                shown = percent;
                setActivity({ phase: "downloading", targetVersion: latest, fraction: percent / 100 }, false);
                context.progress(`Downloading omg ${latest}`, percent / 100);
              }
            },
            {
              ...(options.verifyCodesign === false ? { verifyCodesign: false } : {}),
              onPhase: (phase, version) => {
                setActivity({ phase, targetVersion: version }, false);
                if (phase === "verifying") context.progress(`Verifying omg ${version}`);
              },
            },
          );
          if (!newer(downloaded.version, current)) {
            await rm(downloaded.folder, { recursive: true, force: true }).catch(() => {});
            throw new EngineError("failed", `Update source served version ${downloaded.version}, which is not newer than ${current}. Nothing was changed.`);
          }
          if (expected && downloaded.version !== expected) {
            await rm(downloaded.folder, { recursive: true, force: true }).catch(() => {});
            throw new EngineError("conflict", `Expected omg ${expected}, but the downloaded package is ${downloaded.version}. Nothing was changed.`, { reason: "version_changed" });
          }
          if (downloaded.source) foundSource = downloaded.source;
          setActivity(undefined, false);
          offer({ available: downloaded.version, staged: downloaded });
        }
        if (input.download) {
          setActivity(undefined, false);
          return { text: `Downloaded omg ${staged?.version ?? latest}. \`omg update\` puts it in place and starts the engine again.`, data: { current, latest: staged?.version ?? latest, downloaded: staged?.version ?? latest } };
        }
        const targetStaged = pinnedStaged ?? staged;
        if (!targetStaged || !newer(targetStaged.version, current)) throw new EngineError("failed", `Staged update is not newer than ${current}. Nothing was changed.`);
        if (expected && targetStaged.version !== expected) {
          throw new EngineError("conflict", `Expected omg ${expected}, but the staged package is ${targetStaged.version}. Nothing was changed.`, { reason: "version_changed" });
        }
        // Chats and generations finish first: their programs run from the package being replaced. From the moment
        // none runs, none starts until the engine has stopped.
        for (let running = options.others(context.jobId); running > 0; running = options.others(context.jobId)) {
          setActivity({ phase: "waiting", targetVersion: targetStaged.version, waitingFor: running }, false);
          context.progress(`Waiting for ${running} running task${running === 1 ? "" : "s"} to finish`);
          await new Promise((resolve) => setTimeout(resolve, 1000));
          context.signal.throwIfAborted();
        }
        options.hold(`OhMyGame is updating to ${targetStaged.version} and starts again in a moment.`);
        setActivity({ phase: "installing", targetVersion: targetStaged.version }, false);
        context.progress(`Installing omg ${targetStaged.version}`);
        let version: string;
        const managedBySetup = bySetup(root);
        try {
          version = await installStaged(root, targetStaged, managedBySetup ? { afterPid: process.pid, restart: true, ...(options.home ? { home: options.home } : {}) } : {});
        } catch (cause) {
          options.hold(undefined);
          setActivity(undefined, false);
          throw cause;
        }
        setActivity({ phase: "restarting", targetVersion: version }, false);
        offer({ available: undefined, staged: undefined });
        // For Windows installer copies, the installer waits for this process to stop and then reopens the desktop app
        // (if it was running) or restarts the engine (`omg status`) for CLI/browser users.
        if (!managedBySetup) options.relaunch(relaunchCli(root));
        // After the answer is on its way.
        setTimeout(options.stop, 300).unref();
        return { text: `Updated omg ${current} → ${version}. The engine starts again with it.`, data: { current, latest: version, updated: true } };
      } catch (cause) {
        setActivity(undefined, false);
        throw cause;
      } finally {
        installing = false;
      }
    },
  });
  return {
    entries: [entry, releaseNotesEntry({ root })],
    available: () => available,
    downloaded: () => effectiveDownloaded(available, staged),
    check: () => checkStatus,
    activity: () => activity,
    async installOnExit() {
      await stopAutoDownload();
      if (!root || installing || config.get("update.auto").value !== "on") return;
      const ready = usableStaged(available, staged);
      if (!ready) return;
      installing = true;
      try {
        const version = await installStaged(root, ready, bySetup(root) ? { afterPid: process.pid, restart: false, ...(options.home ? { home: options.home } : {}) } : {});
        staged = undefined;
        available = undefined;
        options.log(`auto-update installed omg ${version} on exit`);
      } catch (cause) {
        options.log(`auto-update install on exit: ${cause instanceof Error ? cause.message : String(cause)}`);
      } finally {
        installing = false;
      }
    },
    stop() {
      stopped = true;
      checkAbort.abort();
      clearRetry();
      clearTimeout(delayTimer);
      clearInterval(timer);
      autoDownload?.abort();
    },
  };
}
