// Finding and starting the programs the engine runs (agents, plugins' programs, npm). On Windows a program is
// `name` plus one of PATHEXT's extensions, and a `.cmd` or `.bat` (what npm installs) only starts through cmd.exe with
// its arguments quoted for it, which cross-spawn does; elsewhere both are the plain thing.
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import crossSpawn from "cross-spawn";

/** The file `name` names in `folder`, if there is one (on Windows trying PATHEXT's extensions). */
export function programIn(folder: string, name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const extensions = platform === "win32" && !path.extname(name) ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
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

/** `spawn`, for a program that may be a Windows `.cmd`. */
export const spawnProgram = (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => crossSpawn(command, args, options);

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
    const timer = timeout ? setTimeout(() => child.kill(), timeout) : undefined;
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
