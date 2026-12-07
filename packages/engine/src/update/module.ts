// `omg update`: replaces the installed package with the newest from where install.sh downloads it (a URL or a
// folder), as install.sh does: omg-<os>-<arch>.tar.gz, its .sha256, and its .version (which `bun run package`
// writes). The download is checked, unpacked beside the install and swapped in by renaming, so a failure leaves the
// install as it was; then the engine stops, and the next command starts the new one. Windows won't rename a folder
// while a program in it runs (this engine's node.exe, the omg.exe waiting for the answer) but will rename the running
// file itself, so there a folder that won't move goes a file at a time, and what is still running stays in the old
// copy until the next update clears it. Running from the source repository there is nothing to replace. Signing the package is the maintainer's (it needs their certificate).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import type { Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { ENGINE_VERSION } from "../core/version.ts";
import { netFetch } from "../core/network.ts";

/** Where packages come from without update.url: OhMyGame's mirror, then the latest GitHub release if it can't be reached. */
export const DEFAULT_DOWNLOADS = ["https://updates.ohmygame.ai/desktop/omg/latest", "https://github.com/WhiteTowerAI/ohmygame/releases/latest/download"];
const EXE = process.platform === "win32" ? ".exe" : "";
/** Windows' own tar (10 1803 and later): a Git for Windows tar earlier on PATH takes `C:` for a remote host. */
export const TAR = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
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

/** A file from the download place: fetched, or read from a folder. */
async function fetchFile(source: string, name: string, target: string, signal?: AbortSignal): Promise<void> {
  if (isUrl(source)) await writeFile(target, new Uint8Array(await (await download(source, name, signal)).arrayBuffer()));
  else await copyFile(inFolder(source, name), target);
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
    const child = spawn(TAR, ["-xzf", archive, "-C", folder], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => (errors += String(chunk)));
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new EngineError("failed", `The download couldn't be unpacked: ${errors.trim() || `tar exited ${code}`}`))));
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

/**
 * Downloads and checks the package, then puts it in `root`'s place; the old one is removed. Returns the version
 * installed. Nothing in `root` changes until the new package is whole.
 */
export async function applyUpdate(root: string, source: string, signal?: AbortSignal): Promise<string> {
  const name = packageName();
  // What an earlier update on Windows couldn't remove while it ran.
  for (const entry of await readdir(path.dirname(root))) if (entry.startsWith(UPDATE_PREFIX)) await rm(path.join(path.dirname(root), entry), { recursive: true, force: true }).catch(() => {});
  // Beside the install, so the swap is a rename on the same disk.
  const work = await mkdtemp(path.join(path.dirname(root), UPDATE_PREFIX));
  try {
    const version = await readText(source, `${name}.version`, signal);
    const archive = path.join(work, `${name}.tar.gz`);
    await fetchFile(source, `${name}.tar.gz`, archive, signal);
    const expected = (await readText(source, `${name}.tar.gz.sha256`, signal)).split(/\s+/)[0];
    if ((await sha256(archive)) !== expected) throw new EngineError("failed", "The download is damaged (its SHA-256 doesn't match). Nothing was changed.");
    const unpacked = path.join(work, "unpacked");
    await mkdir(unpacked);
    await untar(archive, unpacked);
    const fresh = path.join(unpacked, name);
    if (!existsSync(path.join(fresh, "bin", `omg${EXE}`))) throw new EngineError("failed", `The download has no bin/omg${EXE}. Nothing was changed.`);
    signal?.throwIfAborted();
    const old = path.join(work, "old");
    await move(root, old);
    try {
      await move(fresh, root);
    } catch (cause) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
      await move(old, root);
      throw cause;
    }
    return version;
  } finally {
    // On Windows the programs still running from the old copy keep it; the next update removes it.
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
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
export function updateEntries(options: { config: Config; root: string | undefined; stop: () => void; log: (message: string) => void }): { entries: Entry[]; available: () => string | undefined; stop(): void } {
  const { config, root } = options;
  const current = installedVersion(root);
  const sources = () => {
    const chosen = config.get("update.url").value;
    return chosen ? [chosen] : DEFAULT_DOWNLOADS;
  };
  let available: string | undefined;
  const look = async () => {
    try {
      const { version } = await newest(sources());
      available = newer(version, current) ? version : undefined;
    } catch (cause) {
      options.log(`update check: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };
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
    description: `Downloads the newest package for this computer from where install.sh does (the update.url setting; OhMyGame's mirror, else the latest GitHub release, by default), checks its SHA-256 and puts it in place of this one; the engine then stops, and the next command starts the new version. --check only says whether there is one. Your games and settings stay as they are.`,
    risk: "write",
    scope: "global",
    input: Type.Object({ check: Type.Boolean({ default: false, description: "Only say whether a newer version is there" }) }),
    async run(input, context) {
      const { version: latest, source } = await newest(sources(), context.signal);
      const later = newer(latest, current);
      available = later ? latest : undefined;
      if (input.check || !later) {
        const text = later ? `omg ${latest} is available (this is ${current}). \`omg update\` installs it.` : `omg ${current} is the newest version.`;
        return { text, data: { current, latest, available: later, installed: Boolean(root) } };
      }
      if (!root) throw new EngineError("invalid_input", `omg ${latest} is available, but this engine runs from the source repository; update that with git, or install the package with install.sh.`);
      context.progress(`Downloading omg ${latest}`);
      const version = await applyUpdate(root, source, context.signal);
      available = undefined;
      // After the answer is on its way: the next command starts the new engine.
      setTimeout(options.stop, 300).unref();
      return { text: `Updated omg ${current} → ${version}. The engine restarts with it on the next command.`, data: { current, latest: version, updated: true } };
    },
  });
  return { entries: [entry], available: () => available, stop: () => clearInterval(timer) };
}
