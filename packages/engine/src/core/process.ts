// Finding and starting the programs the engine runs (agents, plugins' programs, npm). On Windows a program is
// `name` plus one of PATHEXT's extensions, and a `.cmd` or `.bat` (what npm installs) only starts through cmd.exe with
// its arguments quoted for it, which cross-spawn does; elsewhere both are the plain thing.
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import crossSpawn from "cross-spawn";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { EngineError } from "./errors.ts";

/** Windows' own tar (10 1803 and later): a Git for Windows tar earlier on PATH takes `C:` for a remote host. */
export const TAR = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const POWERSHELL = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
const WINDOWS_PROGRAM_EXTENSIONS = ".COM;.EXE;.BAT;.CMD";
const WINDOWS_PATH_TTL_MS = 15_000;
const execFileAsync = promisify(execFile);
let cachedWindowsPath: string[] = [];
let windowsPathReadAt = -Infinity;
let windowsPathRefresh: Promise<void> | undefined;

/** Reads `name` from `env`, matching case-insensitively on Windows where plain env copies may hold `Path` or `LocalAppData`. */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) if (key.toLowerCase() === lower) return value;
  return undefined;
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

/** Coalesce registry reads. Lookups can use the last good result while a refresh is in flight. */
export function refreshWindowsPath(): Promise<void> | undefined {
  if (process.platform !== "win32") return undefined;
  if (windowsPathRefresh) return windowsPathRefresh;
  if (performance.now() - windowsPathReadAt < WINDOWS_PATH_TTL_MS) return undefined;
  windowsPathRefresh = Promise.resolve()
    .then(async () => {
      const { stdout } = await execFileAsync(
        POWERSHELL,
        ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::GetEnvironmentVariable('Path','Machine')"],
        { encoding: "utf8", timeout: 3_000, windowsHide: true },
      );
      cachedWindowsPath = parseWindowsPath(stdout);
    })
    .catch(() => {})
    .finally(() => {
      windowsPathReadAt = performance.now();
      windowsPathRefresh = undefined;
    });
  return windowsPathRefresh;
}

/** The inherited PATH, with new registry entries after the process's original entries. */
export function inheritedPath(): string | undefined {
  const current = envValue(process.env, "PATH");
  if (process.platform !== "win32" || !cachedWindowsPath.length) return current;
  const seen = new Set(pathEntries(current, "win32").map((folder) => folder.toLowerCase()));
  return [current, ...cachedWindowsPath.filter((folder) => !seen.has(folder.toLowerCase()))].filter(Boolean).join(";");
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

/** Why a TAR run failed, in words for an error message: it didn't start, tar's own message, or how it ended. */
export function tarFailure(result: { error?: Error; status: number | null; signal?: NodeJS.Signals | null; stderr?: string }): string {
  if (result.error) return `${path.basename(TAR)} couldn't start (${result.error.message})`;
  const said = result.stderr?.trim();
  if (said) return said;
  return result.signal ? `tar was stopped (${result.signal})` : `tar exited with code ${result.status} and said nothing`;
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
 * `spawn`, for a program that may be a Windows `.cmd`. On Windows a console program the engine starts would get a
 * console window of its own (the engine has none), so it runs hidden; one started `detached` gets no console at all,
 * and isn't hidden, because hiding would hide the window of a program the person opened (an editor).
 */
export function spawnProgram(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  let env = options.env;
  if (process.platform === "win32") {
    const current = envValue(process.env, "PATH");
    const updated = cachedWindowsPath.length ? inheritedPath() : current;
    const paths = Object.entries(env ?? process.env).filter(([key]) => key.toLowerCase() === "path");
    // A copied environment inherits the process PATH. Leave a caller's different PATH alone.
    const inherited = !env || env === process.env || (paths.length > 0 && paths.every(([, value]) => value === current));
    const effective = inherited ? updated : envValue(env!, "PATH");
    if ((inherited && updated !== current) || paths.length > 1) {
      env = { ...(env ?? process.env), PATH: effective };
      for (const [key] of paths) if (key !== "PATH") delete env[key];
    }
  }
  return crossSpawn(command, args, { windowsHide: !options.detached, ...options, ...(env ? { env } : {}) });
}

/**
 * Stops `child`. On Windows with everything it started: a `.cmd`'s program runs under cmd.exe, which `kill` alone
 * would stop and leave the program running (and its folder in use). Resolves once that is done.
 */
export function killProgram(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (process.platform !== "win32" || !child.pid || child.exitCode !== null || child.signalCode !== null) {
    child.kill(signal);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const taskkill = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    taskkill.once("error", () => {
      child.kill(signal);
      resolve();
    });
    taskkill.once("close", () => resolve());
  });
}

/**
 * Stops `child` and its entire process tree, waiting for exit. On POSIX, pass `detached: true` only when `child` was
 * spawned with `detached: true` (its own process group) so `-pid` signals the child group rather than the engine's.
 */
export async function killProcessTree(child: ChildProcess, options: { detached?: boolean; graceMs?: number } = {}): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    const done = () => resolve();
    child.once("exit", done);
    child.once("close", done);
  });
  if (process.platform === "win32") {
    await killProgram(child);
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, options.graceMs ?? 3_000).unref())]);
    return;
  }
  const send = (signal: NodeJS.Signals) => {
    try {
      if (options.detached && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // Already exited.
    }
  };
  send("SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), options.graceMs ?? 3_000);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    send("SIGKILL");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000).unref())]);
  }
}

/**
 * Where `command` is on the PATH (plus `extra` folders before falling back to the live Windows registry PATH when
 * searching `process.env`).
 */
export function onPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { extra?: readonly string[]; accept?: (file: string) => boolean; platform?: NodeJS.Platform } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const folders = [...pathEntries(envValue(env, "PATH", platform), platform), ...(options.extra ?? [])];
  const check = (folder: string) => {
    const found = folder ? programIn(folder, command, env, platform) : undefined;
    return found && (!options.accept || options.accept(found)) ? found : undefined;
  };
  for (const folder of folders) {
    const found = check(folder);
    if (found) return found;
  }
  if (platform === "win32" && env === process.env) {
    void refreshWindowsPath();
    const seen = new Set(folders.filter(Boolean).map((folder) => folder.toLowerCase()));
    for (const folder of cachedWindowsPath) {
      if (seen.has(folder.toLowerCase())) continue;
      const found = check(folder);
      if (found) return found;
    }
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
    await refreshWindowsPath();
    found = onPath(command);
  }
  return new Promise((resolve, reject) => {
    const child = spawnProgram(found ?? command, args, { stdio: "ignore", detached: true });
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

export interface Ran {
  stdout: string;
  stderr: string;
  /** The exit code; null when it was killed (the time ran out, the call was cancelled). */
  code: number | null;
}

/**
 * Runs `command` to the end and gives what it printed, as `execFile` would; rejects only when it couldn't start.
 * `timeout` kills it after that many milliseconds; output past `maxBuffer` bytes is dropped.
 */
export function execProgram(command: string, args: readonly string[], options: SpawnOptions & { timeout?: number; maxBuffer?: number; input?: string } = {}): Promise<Ran> {
  const { timeout, maxBuffer = 1024 * 1024, input, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawnProgram(command, args, { ...spawnOptions, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout = (stdout + chunk).slice(0, maxBuffer)));
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(0, maxBuffer)));
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
    const timer = timeout ? setTimeout(() => void killProgram(child), timeout) : undefined;
    child.once("error", (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: signal ? null : code });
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

  #take(): void {
    const line = this.#pieces.join("").replace(/\r$/, "");
    this.#pieces = [];
    if (line.trim()) this.#line(line);
  }
}

/** Calls `record` with each JSON record a program writes, one a line; lines that aren't one are skipped. */
export function readRecords(stream: Readable, record: (record: Message) => void): void {
  const decoder = new StringDecoder("utf8");
  const lines = new Lines((line) => {
    let parsed: Message;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    record(parsed);
  });
  stream.on("data", (chunk: Buffer) => lines.push(decoder.write(chunk)));
  stream.on("end", () => {
    lines.push(decoder.end());
    lines.end();
  });
}
