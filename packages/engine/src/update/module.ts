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
import { createReadStream, createWriteStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Type } from "typebox";
import type { Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { ENGINE_VERSION } from "../core/version.ts";
import { netFetch } from "../core/network.ts";
import { TAR, tarFailure, tarPath } from "../core/process.ts";
import type { UpdateChangedEvent } from "@omg/protocol";

/** Where packages come from without update.url: OhMyGame's mirror, then the latest GitHub release if it can't be reached. */
export const DEFAULT_DOWNLOADS = ["https://updates.ohmygame.ai/desktop/omg/latest", "https://github.com/WhiteTowerAI/ohmygame/releases/latest/download"];
const EXE = process.platform === "win32" ? ".exe" : "";
const UPDATE_PREFIX = ".omg-update-";
/** How often a running engine looks for a newer version. */
const CHECK_EVERY_MS = 24 * 60 * 60_000;

/** The package's folder (with bin/omg, or bin/omg.exe, and lib/omg/), when the engine runs from an installed package. */
export function installRoot(engineFolder = import.meta.dirname): string | undefined {
  const root = path.resolve(engineFolder, "../../..");
  return path.basename(engineFolder) === "engine" && existsSync(path.join(root, "bin", `omg${EXE}`)) && existsSync(path.join(root, "lib", "omg")) ? root : undefined;
}

/** The installed package's version (lib/omg/VERSION), else the engine's own. */
export function installedVersion(root: string | undefined): string {
  if (!root) return ENGINE_VERSION;
  try {
    return readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8").trim() || ENGINE_VERSION;
  } catch {
    return ENGINE_VERSION;
  }
}

export const packageName = () => `omg-${process.platform}-${process.arch === "x64" ? "x64" : process.arch}`;
/** Windows NSIS installer file name for `version`. */
export const setupName = (version: string) => `OhMyGame-${version}-win-x64-setup.exe`;
/** Whether `root` was installed by the Windows installer (has `uninstall.exe`), so updates go through it. */
export const bySetup = (root: string): boolean => process.platform === "win32" && existsSync(path.join(root, "uninstall.exe"));

/** Arguments for running Tauri's Windows NSIS installer silently from `omg update` (`/D=` must be last and unquoted; `/OMG_RESTART` avoids prefix-matching Tauri's `/R`). */
export function setupUpdateArgs(root: string, options: { afterPid?: number; restart?: boolean } = {}): string[] {
  return ["/S", "/UPDATE", "/NS", ...(options.afterPid ? [`/AFTER=${options.afterPid}`] : []), ...(options.restart ? ["/OMG_RESTART"] : []), `/D=${root}`];
}

/** True when `candidate` is a later version than `current`: numbers compared in order; a pre-release (`-…`) comes before its release. */
export function newer(candidate: string, current: string): boolean {
  const parse = (version: string) => {
    const [main = "", pre] = version.trim().replace(/^v/, "").split("-", 2);
    return { parts: main.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
  };
  const one = parse(candidate);
  const other = parse(current);
  for (let index = 0; index < Math.max(one.parts.length, other.parts.length); index++) {
    const difference = (one.parts[index] ?? 0) - (other.parts[index] ?? 0);
    if (difference) return difference > 0;
  }
  if (one.pre === other.pre) return false;
  if (one.pre === undefined) return true;
  if (other.pre === undefined) return false;
  // As semver orders pre-releases: part by part, numbers as numbers (beta.10 after beta.6), more parts later.
  const mine = one.pre.split(".");
  const theirs = other.pre.split(".");
  for (let index = 0; index < Math.min(mine.length, theirs.length); index++) {
    const [a = "", b = ""] = [mine[index], theirs[index]];
    if (a === b) continue;
    const [x, y] = [/^\d+$/.test(a) ? Number(a) : undefined, /^\d+$/.test(b) ? Number(b) : undefined];
    if (x !== undefined && y !== undefined) return x > y;
    if (x !== undefined || y !== undefined) return y !== undefined;
    return a > b;
  }
  return mine.length > theirs.length;
}

/** This computer or the local network (where a maintainer serves a test build), the only places plain http is used. */
function nearby(host: string): boolean {
  if (["localhost", "[::1]"].includes(host)) return true;
  const [a = -1, b = -1] = host.split(".").map(Number);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** A file from the download place over HTTPS (or http nearby). */
async function download(source: string, name: string, signal?: AbortSignal): Promise<Response> {
  const url = `${source.replace(/\/+$/, "")}/${name}`;
  const parsed = new URL(url);
  if (parsed.protocol === "http:" && !nearby(parsed.hostname)) throw new EngineError("invalid_input", `Updates download over HTTPS, not ${parsed.origin}.`);
  const response = await netFetch(url, { ...(signal ? { signal } : {}), redirect: "follow" }).catch((cause: unknown) => {
    throw new EngineError("unavailable", `Couldn't reach ${parsed.origin}: ${cause instanceof Error ? cause.message : String(cause)}`);
  });
  if (!response.ok) throw new EngineError(response.status === 404 ? "not_found" : "unavailable", `${url} answered ${response.status}.`);
  return response;
}

const isUrl = (source: string) => /^https?:\/\//.test(source);

function inFolder(source: string, name: string): string {
  const file = path.join(source, name);
  if (!existsSync(file)) throw new EngineError("not_found", `There is no ${name} in ${source}.`);
  return file;
}

/** A file from the download place: fetched (saying how much of it has come, when its size is known), or read from a folder. */
async function fetchFile(source: string, name: string, target: string, signal?: AbortSignal, onProgress?: (fraction: number) => void): Promise<void> {
  if (!isUrl(source)) return copyFile(inFolder(source, name), target);
  const response = await download(source, name, signal);
  const total = Number(response.headers.get("content-length")) || 0;
  let received = 0;
  const counting = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      if (total) onProgress?.(Math.min(received / total, 1));
      done(null, chunk);
    },
  });
  if (!response.body) throw new EngineError("unavailable", `${source} sent no ${name}.`);
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), counting, createWriteStream(target), ...(signal ? [{ signal }] : []));
}

/** A small text file from the download place, kept in memory: nothing is left behind if the engine stops meanwhile. */
async function readText(source: string, name: string, signal?: AbortSignal): Promise<string> {
  return (isUrl(source) ? await (await download(source, name, signal)).text() : readFileSync(inFolder(source, name), "utf8")).trim();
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

/** The newest version for this computer's package, from the first of `sources` that answers, and that place. */
export async function newest(sources: string[], signal?: AbortSignal): Promise<{ version: string; source: string }> {
  let failure: unknown;
  for (const source of sources) {
    try {
      return { version: await readText(source, `${packageName()}.version`, signal), source };
    } catch (cause) {
      signal?.throwIfAborted();
      failure = cause;
    }
  }
  throw failure;
}

/** A package downloaded, checked and unpacked beside the install, waiting to be put in its place. */
export interface Staged {
  version: string;
  /** The work folder beside the install; the package is `folder`/unpacked/<name>. */
  folder: string;
  /** The source URL/path it was downloaded from, when recorded. */
  source?: string;
}

/** Downloads and checks the package and stages it beside `root` (unpacked for archives, or `setup.exe` for Windows installer copies); nothing in `root` changes. */
export async function stageUpdate(root: string, source: string, signal?: AbortSignal, onProgress?: (fraction: number) => void): Promise<Staged> {
  const name = packageName();
  const fromSetup = bySetup(root);
  // Beside `root` (outside `$INSTDIR` for NSIS too), so swaps stay on the same disk and each install/test stays isolated.
  const parent = path.dirname(root);
  // What an earlier update left: on Windows what it couldn't remove while it ran, or a download not put in place.
  for (const entry of await readdir(parent)) if (entry.startsWith(UPDATE_PREFIX)) await rm(path.join(parent, entry), { recursive: true, force: true }).catch(() => {});
  const folder = await mkdtemp(path.join(parent, UPDATE_PREFIX));
  try {
    const version = await readText(source, `${name}.version`, signal);
    const artifact = fromSetup ? setupName(version) : `${name}.tar.gz`;
    const file = path.join(folder, fromSetup ? "setup.exe" : artifact);
    await fetchFile(source, artifact, file, signal, onProgress);
    const expected = (await readText(source, `${artifact}.sha256`, signal)).split(/\s+/)[0];
    if ((await sha256(file)) !== expected) throw new EngineError("failed", "The download is damaged (its SHA-256 doesn't match). Nothing was changed.");
    if (!fromSetup) {
      const unpacked = path.join(folder, "unpacked");
      await mkdir(unpacked);
      await untar(file, unpacked);
      await rm(file, { force: true });
      if (!existsSync(path.join(unpacked, name, "bin", `omg${EXE}`))) throw new EngineError("failed", `The download has no bin/omg${EXE}. Nothing was changed.`);
    }
    signal?.throwIfAborted();
    // Last, so a folder with it is a whole download: `findStaged` picks it up after the engine starts again.
    await writeFile(path.join(folder, "source"), `${source}\n`);
    await writeFile(path.join(folder, "version"), `${version}\n`);
    return { version, folder, source };
  } catch (cause) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw cause;
  }
}

/** A whole download an earlier engine left beside `root`, to put in place without downloading it again. */
export function findStaged(root: string): Staged | undefined {
  const fromSetup = bySetup(root);
  const parent = path.dirname(root);
  if (!existsSync(parent)) return undefined;
  const name = packageName();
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
      const ready = fromSetup ? existsSync(path.join(folder, "setup.exe")) : existsSync(path.join(folder, "unpacked", name, "bin", `omg${EXE}`));
      if (version && ready) return { version, folder, ...(source ? { source } : {}) };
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
    await new Promise<void>((resolve, reject) => {
      // `windowsVerbatimArguments` keeps NSIS's trailing `/D=<root>` unquoted even when `root` contains spaces.
      const child = spawn(setup, setupUpdateArgs(root, options), { detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true, env });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
    return staged.version;
  }
  const fresh = path.join(staged.folder, "unpacked", packageName());
  if (!existsSync(path.join(fresh, "bin", `omg${EXE}`))) throw new EngineError("failed", "The downloaded update is gone; download it again.");
  try {
    const old = path.join(staged.folder, "old");
    await move(root, old);
    try {
      await move(fresh, root);
    } catch (cause) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
      await move(old, root);
      throw cause;
    }
    return staged.version;
  } finally {
    // On Windows the programs still running from the old copy keep it; the next update removes it.
    await rm(staged.folder, { recursive: true, force: true }).catch(() => {});
  }
}

/** Downloads and checks the package, then puts it in `root`'s place. Nothing in `root` changes until the new package is whole. */
export async function applyUpdate(root: string, source: string, signal?: AbortSignal): Promise<string> {
  return installStaged(root, await stageUpdate(root, source, signal));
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

/** `omg update`, and a look for a newer version once a day while an installed engine runs. */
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
}): { entries: Entry[]; available: () => string | undefined; downloaded: () => string | undefined; installOnExit(): Promise<void>; stop(): void } {
  const { config, root } = options;
  const current = installedVersion(root);
  const sources = () => {
    const chosen = config.get("update.url").value;
    return chosen ? [chosen] : DEFAULT_DOWNLOADS;
  };
  let available: string | undefined;
  let foundSource: string | undefined;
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
  const offer = (next: { available: string | undefined; staged: Staged | undefined }) => {
    const changed = next.available !== available || next.staged?.version !== staged?.version;
    available = next.available;
    staged = next.staged;
    if (changed) options.changed({ ...(available ? { available } : {}), ...(staged ? { downloaded: staged.version } : {}) });
  };
  const stageInBackground = () => {
    if (!root || config.get("update.auto").value !== "on" || !available || !foundSource || installing || autoDownload) return;
    if (staged?.version === available && staged.source === foundSource && existsSync(staged.folder)) return;
    const version = available;
    const source = foundSource;
    const controller = new AbortController();
    autoDownload = controller;
    const work = stageUpdate(root, source, controller.signal)
      .then((ready) => {
        if (controller.signal.aborted || config.get("update.auto").value !== "on" || available !== version || !sources().includes(source)) {
          void rm(ready.folder, { recursive: true, force: true }).catch(() => {});
          return;
        }
        offer({ available, staged: ready });
      })
      .catch((cause) => {
        if (!controller.signal.aborted) options.log(`auto-update download: ${cause instanceof Error ? cause.message : String(cause)}`);
      })
      .finally(() => {
        if (autoDownload === controller) {
          autoDownload = undefined;
          autoPromise = undefined;
        }
      });
    autoPromise = work;
  };
  const look = async () => {
    try {
      const found = await newest(sources());
      foundSource = found.source;
      offer({ available: newer(found.version, current) ? found.version : undefined, staged });
      stageInBackground();
    } catch (cause) {
      options.log(`update check: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };
  config.onChange((key) => {
    if (key === "update.auto") {
      if (config.get("update.auto").value === "on") stageInBackground();
      else autoDownload?.abort();
    } else if (key === "update.url") {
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
  let timer: NodeJS.Timeout | undefined;
  if (root && !process.env.OMG_NO_UPDATE_CHECK) {
    void look();
    timer = setInterval(() => void look(), CHECK_EVERY_MS);
    timer.unref();
  }
  const entry = defineEntry({
    name: "update",
    command: ["update"],
    agents: false,
    summary: "Update omg to the newest version",
    description: `Downloads the newest package for this computer from where install.sh does (the update.url setting; OhMyGame's mirror, else the latest GitHub release, by default), checks its SHA-256 and puts it in place of this one once nothing else is running (it waits for chats and generations to finish); the engine then starts again with it. --download only downloads it, to put in place later. --check only says whether there is one. Your games and settings stay as they are.`,
    risk: "write",
    scope: "global",
    input: Type.Object({
      check: Type.Boolean({ default: false, description: "Only say whether a newer version is there" }),
      download: Type.Boolean({ default: false, description: "Only download it, to put in place later" }),
    }),
    async run(input, context) {
      const install = !input.check && !input.download;
      let found: { version: string; source: string } | undefined;
      try {
        found = await newest(sources(), context.signal);
      } catch (cause) {
        // Offline, with a whole download here: that goes in place.
        if (!install || !root || !staged || !existsSync(staged.folder)) throw cause;
      }
      const latest = found?.version ?? staged!.version;
      if (found) foundSource = found.source;
      const later = newer(latest, current);
      offer({ available: later ? latest : undefined, staged });
      if (input.check || !later) {
        if (input.check && later) stageInBackground();
        const text = later ? `omg ${latest} is available (this is ${current}). \`omg update\` installs it.` : `omg ${current} is the newest version.`;
        return { text, data: { current, latest, available: later, installed: Boolean(root), ...(staged ? { downloaded: staged.version } : {}) } };
      }
      if (!root) throw new EngineError("invalid_input", `omg ${latest} is available, but this engine runs from the source repository; update that with git, or install the package with install.sh.`);
      if (install && installing) throw new EngineError("conflict", "OhMyGame is already being updated.");
      await stopAutoDownload();
      installing = install;
      try {
        if (found && (staged?.version !== latest || (staged.source && staged.source !== found.source) || !existsSync(staged.folder))) {
          offer({ available, staged: undefined });
          let shown = -1;
          context.progress(`Downloading omg ${latest}`, 0);
          offer({
            available,
            staged: await stageUpdate(root, found.source, context.signal, (fraction) => {
              const percent = Math.floor(fraction * 100);
              if (percent !== shown) context.progress(`Downloading omg ${latest}`, (shown = percent) / 100);
            }),
          });
        }
        if (input.download) return { text: `Downloaded omg ${latest}. \`omg update\` puts it in place and starts the engine again.`, data: { current, latest, downloaded: latest } };
        // Chats and generations finish first: their programs run from the package being replaced. From the moment
        // none runs, none starts until the engine has stopped.
        for (let running = options.others(context.jobId); running > 0; running = options.others(context.jobId)) {
          context.progress(`Waiting for ${running} running task${running === 1 ? "" : "s"} to finish`);
          await new Promise((resolve) => setTimeout(resolve, 1000));
          context.signal.throwIfAborted();
        }
        options.hold(`OhMyGame is updating to ${latest} and starts again in a moment.`);
        context.progress(`Installing omg ${latest}`);
        let version: string;
        const managedBySetup = bySetup(root);
        try {
          version = await installStaged(root, staged!, managedBySetup ? { afterPid: process.pid, restart: true, ...(options.home ? { home: options.home } : {}) } : {});
        } catch (cause) {
          options.hold(undefined);
          throw cause;
        }
        offer({ available: undefined, staged: undefined });
        // For Windows installer copies, the installer waits for this process to stop and then reopens the desktop app
        // (if it was running) or restarts the engine (`omg status`) for CLI/browser users.
        if (!managedBySetup) options.relaunch(path.join(root, "bin", `omg${EXE}`));
        // After the answer is on its way.
        setTimeout(options.stop, 300).unref();
        return { text: `Updated omg ${current} → ${version}. The engine starts again with it.`, data: { current, latest: version, updated: true } };
      } finally {
        if (install) installing = false;
      }
    },
  });
  return {
    entries: [entry],
    available: () => available,
    downloaded: () => staged?.version,
    async installOnExit() {
      await stopAutoDownload();
      if (!root || installing || config.get("update.auto").value !== "on" || !staged || !existsSync(staged.folder)) return;
      if (!newer(staged.version, current)) return;
      if (staged.source && !sources().includes(staged.source)) return;
      installing = true;
      try {
        const version = await installStaged(root, staged, bySetup(root) ? { afterPid: process.pid, restart: false, ...(options.home ? { home: options.home } : {}) } : {});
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
      clearInterval(timer);
      autoDownload?.abort();
    },
  };
}
