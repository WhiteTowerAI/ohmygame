// What a shared game is made of, by OhMyGame's rules: a static game shares its
// folder; a game with package.json shares what its build script puts in
// dist/, build/ or out/. Never tools, history or OhMyGame's own files. Packed
// as a zip, as the cloud's deployments take it.
import { killProgram, spawnProgram } from "../core/process.ts";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, open, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { parseJson } from "../core/stored.ts";
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";
import { EngineError } from "../core/errors.ts";
import { chosenDesign, PROJECT_FILE } from "../project/paths.ts";

const deflateRawAsync = promisify(deflateRaw);

/** The cloud takes deployments up to this size. */
export const MAX_SHARE_BYTES = 100 * 1024 * 1024;
const BUILD_FOLDERS = ["dist", "build", "out"];

export interface PackFile {
  /** Relative, with forward slashes. */
  path: string;
  bytes: number;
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

/** npm, unless a lockfile says otherwise. */
function packageManager(root: string): string {
  if (existsSync(path.join(root, "bun.lock")) || existsSync(path.join(root, "bun.lockb"))) return "bun";
  if (existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(path.join(root, "yarn.lock"))) return "yarn";
  return "npm";
}

async function buildScript(root: string): Promise<string | undefined> {
  const json = await readPackageJson(root);
  if (!json) return undefined;
  const build = json.scripts?.build;
  if (typeof build !== "string" || !build.trim()) throw new EngineError("invalid_input", "This game has a package.json without a build script, so there is nothing to share. Add scripts.build, or remove package.json to share the folder as it is.");
  return `${packageManager(root)} run build`;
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
    if (name.startsWith(".") || lower === "node_modules") continue;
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

/** Runs the game's build script; its last lines of errors when it fails. With `install`, installs its dependencies first when they aren't. */
export async function buildGame(root: string, signal: AbortSignal, options: { install?: boolean; progress?: (message: string) => void } = {}): Promise<void> {
  const build = await buildScript(root);
  if (!build) return;
  const json = (await readPackageJson(root))!;
  const needsInstall = Object.keys({ ...json.dependencies, ...json.devDependencies }).length > 0 && !existsSync(path.join(root, "node_modules"));
  const [command, ...args] = build.split(" ");
  if (needsInstall && !options.install) throw new EngineError("invalid_input", "The game's dependencies aren't installed, so it can't be built.", { next: `${command} install` });
  if (needsInstall) {
    options.progress?.(`Installing: ${command} install`);
    await runIn(root, command!, ["install"], signal);
  }
  options.progress?.(`Building: ${build}`);
  await runIn(root, command!, args, signal);
}

async function runIn(root: string, command: string, args: string[], signal: AbortSignal): Promise<void> {
  const shown = [command, ...args].join(" ");
  if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
  // A cancel stops the build with everything it started (killProgram; on POSIX its process group), not only npm's
  // wrapper, and is reported once the build has ended, so it can't write into a build started again.
  const child = spawnProgram(command, args, { cwd: root, env: { ...process.env, BROWSER: "none", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
  const stop = () => {
    void killProgram(child);
    setTimeout(() => void killProgram(child, "SIGKILL"), 500).unref();
  };
  signal.addEventListener("abort", stop, { once: true });
  let output = "";
  const keep = (chunk: Buffer) => (output = `${output}${String(chunk)}`.slice(-4000));
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", (cause: NodeJS.ErrnoException) =>
      reject(
        signal.aborted
          ? new EngineError("cancelled", "Cancelled.")
          : cause.code === "ENOENT"
            ? new EngineError("unavailable", `This game builds with ${command} (its package.json), which isn't on this computer. Install Node.js from nodejs.org, which comes with npm.`)
            : new EngineError("failed", `Couldn't run ${shown}: ${cause.message}`),
      ),
    );
    child.once("close", resolve);
  }).finally(() => signal.removeEventListener("abort", stop));
  if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
  if (code !== 0) throw new EngineError("failed", `${shown} failed:\n${output.trim().split("\n").slice(-20).join("\n")}`);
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

/** Writes `files` from `folder` as a zip at `out`, `replaced` ones with other contents. Timestamps are fixed, so the same files give the same zip. */
export async function writeZip(folder: string, files: PackFile[], out: string, maxBytes = MAX_SHARE_BYTES, replaced: Record<string, Buffer> = {}, purpose = "sharing"): Promise<{ bytes: number; sha256: string }> {
  if (files.length > 0xffff) throw new EngineError("invalid_input", `The game has ${files.length} files, more than ${purpose} takes (65,535).`);
  const handle = await open(out, "wx", 0o600);
  const hash = createHash("sha256");
  let offset = 0;
  const write = async (buffer: Buffer) => {
    offset += buffer.length;
    if (offset > maxBytes) throw new EngineError("invalid_input", `The game is larger than ${maxBytes / 1024 / 1024} MB packed, more than ${purpose} takes.`);
    hash.update(buffer);
    await handle.write(buffer);
  };
  const central: Buffer[] = [];
  // 1980-01-01 00:00 in DOS time.
  const time = 0;
  const date = (0 << 9) | (1 << 5) | 1;
  try {
    for (const file of files) {
      const data = replaced[file.path] ?? (await readWhole(path.join(folder, ...file.path.split("/"))));
      const store = STORED.has(path.extname(file.path).toLowerCase());
      const body = store ? data : await deflateRawAsync(data, { level: 6 });
      const name = Buffer.from(file.path, "utf8");
      const checksum = crc32(data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4); // version needed
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(store ? 0 : 8, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(checksum, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      const at = offset;
      await write(local);
      await write(name);
      await write(body);
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
      entry.writeUInt16LE(20, 6);
      entry.writeUInt16LE(0x0800, 8);
      entry.writeUInt16LE(store ? 0 : 8, 10);
      entry.writeUInt16LE(time, 12);
      entry.writeUInt16LE(date, 14);
      entry.writeUInt32LE(checksum, 16);
      entry.writeUInt32LE(body.length, 20);
      entry.writeUInt32LE(data.length, 24);
      entry.writeUInt16LE(name.length, 28);
      entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // a regular file, rw-r--r--
      entry.writeUInt32LE(at, 42);
      central.push(entry, name);
    }
    const start = offset;
    for (const part of central) await write(part);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    await write(end);
  } catch (cause) {
    await handle.close();
    await rm(out, { force: true });
    throw cause;
  }
  await handle.close();
  return { bytes: offset, sha256: hash.digest("hex") };
}

async function readWhole(file: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(file)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** "12.3 KB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
