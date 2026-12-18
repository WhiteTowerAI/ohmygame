// The programs a plugin may start (`programs` in omg-plugin.json), found and run by the engine for it: a plugin's
// own process can't start any. They run in the project's folder with this person's environment, minus the engine's
// own variables (OMG_*), and their output comes back as text, the end of it when long.
import { isInsidePath } from "../core/relative.ts";
import { envValue, killProgram, normalizeWindowsDrives, onPath, programAt, runnable, spawnProgram, windowsAppPath, windowsFixedDrives } from "../core/process.ts";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { pluginProgram } from "../chat/agents.ts";
import type { Program } from "./manifest.ts";
import type { ExecAnswer, ExecRequest } from "./runner.ts";

/** A plugin program with an optional explicit user-configured override path (never drive-expanded or globbed). */
export type ResolvedProgram = Program & { pointed?: string };

export interface FindProgramOptions {
  platform?: NodeJS.Platform;
  drives?: readonly string[];
  appPaths?: ReadonlyMap<string, string>;
}

const OUTPUT_MAX = 40_000;
/** The places in "find" that aren't on this computer before OhMyGame or the plugin put them there. */
export const NODE = "@node";
export const DATA = "@data/";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 30 * 60_000;

/** Newest first: editors installed side by side are named by version (`2022.3.10f1`, `UE_5.4`). */
const newestFirst = (a: string, b: string) => b.localeCompare(a, "en", { numeric: true });

/**
 * Expands a Windows manifest path anchored at `C:/` across all mounted local fixed drives (e.g. `["C:", "E:"]`) so
 * engines installed on secondary drives are found without hardcoding every drive letter in each plugin manifest.
 */
export function expandWindowsDrives(pattern: string, drives: readonly string[]): string[] {
  if (!/^c:[\\/]/i.test(pattern) || !drives.length) return [pattern];
  const suffix = pattern.slice(2);
  const expanded = normalizeWindowsDrives(drives).map((drive) => `${drive}${suffix}`);
  return expanded.length ? expanded : [pattern];
}

/** The folders and files a path with `*` in some of its parts names, newest first in each such part. */
function expand(pattern: string, platform: NodeJS.Platform = process.platform): string[] {
  const pathApi = platform === "win32" ? path.win32 : path;
  const [first, ...parts] = pattern.split(platform === "win32" ? /[\\/]/ : "/");
  // `C:` alone names that drive's current folder; a pattern means its root.
  let found = [first === "" ? "/" : platform === "win32" && /^[a-z]:$/i.test(first!) ? `${first}\\` : first!];
  for (const part of parts) {
    if (!part.includes("*")) {
      found = found.map((place) => pathApi.join(place, part));
      continue;
    }
    const match = new RegExp(`^${part.split("*").map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, platform === "win32" ? "i" : "");
    found = found.flatMap((place) => {
      try {
        return readdirSync(place).filter((name) => match.test(name) && !name.startsWith(".")).sort(newestFirst).map((name) => pathApi.join(place, name));
      } catch {
        return [];
      }
    });
  }
  return found;
}

/**
 * Every one of the program's places that is there, in the order `find` lists them: explicit user override, names on
 * the PATH (plus Windows Registry `App Paths`), then paths (with `C:/` expanded across local fixed drives on Windows).
 * A `*` in a path's part matches any name there (`/Applications/Unity/Hub/Editor/*\/Unity.app/…`), newest first, so
 * a plugin can pick the version a project needs. `@node` is the Node that runs OhMyGame (for a tool written in
 * JavaScript, which needs no Node of the person's), and `@data/<path>` a program the plugin downloaded into its own
 * folder `data`.
 */
export function findPrograms(
  program: ResolvedProgram,
  data?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: FindProgramOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const useLive = env === process.env && platform === process.platform;
  const drives =
    options.drives ??
    (platform === "win32"
      ? useLive && windowsFixedDrives().length
        ? windowsFixedDrives()
        : [(envValue(env, "SystemDrive", "win32") ?? "C:").slice(0, 2)]
      : []);
  const seen = new Set<string>();
  const found: string[] = [];
  const add = (file: string | undefined) => {
    if (!file) return;
    const key = platform === "win32" ? file.toLowerCase() : file;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(file);
  };
  if (program.pointed) add(programAt(program.pointed, env, platform));
  for (const place of program.find) {
    if (place === NODE) {
      add(process.execPath);
      continue;
    }
    if (place.startsWith(DATA)) {
      const file = data && programAt(path.join(data, place.slice(DATA.length)), env, platform);
      if (file && isInsidePath(data, file)) add(file);
      continue;
    }
    if (!place.includes("/") && !place.includes("\\")) {
      add(onPath(place, env, { accept: (file) => runnable(file, env, platform), platform }));
      if (platform === "win32" && (options.appPaths || useLive)) {
        const registered = windowsAppPath(place, options.appPaths);
        if (registered) add(programAt(registered, env, platform));
      }
      continue;
    }
    const file = place.startsWith("~/") ? path.join(os.homedir(), place.slice(2)) : place;
    const isAbs = platform === "win32" ? /^[A-Za-z]:[\\/]/.test(file) : path.posix.isAbsolute(file);
    if (isAbs) {
      const patterns = platform === "win32" ? expandWindowsDrives(file, drives) : [file];
      for (const pattern of patterns) {
        for (const candidate of pattern.includes("*") ? expand(pattern, platform) : [pattern]) {
          add(programAt(candidate, env, platform));
        }
      }
    }
  }
  return found;
}

/** A plugin's program as its manifest says, with the place the person pointed to (`plugin_program`) looked at first. */
export function programOf(home: string, plugin: string, name: string, program: Program): ResolvedProgram {
  const pointed = pluginProgram(home, plugin, name);
  return pointed ? { ...program, pointed } : program;
}

/** The first of the program's places that is there. */
export function findProgram(
  program: ResolvedProgram,
  data?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: FindProgramOptions = {},
): string | undefined {
  return findPrograms(program, data, env, options)[0];
}

/** This person's environment without the engine's own variables, plus the run's. */
export function environment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  for (const name of Object.keys(extra)) if (!name || /[=\0]/.test(name) || name.toUpperCase().startsWith("OMG_")) throw new EngineError("invalid_input", `host.run: ${name} can't be set`);
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("OMG_")));
  return { ...own, ...extra };
}

/** Runs `executable` in `cwd` until it exits (or the time runs out, or the call is cancelled), or starts it in the background. */
export function runProgram(executable: string, request: ExecRequest, cwd: string, signal: AbortSignal, progress: (line: string) => void): Promise<ExecAnswer> {
  const env = environment(request.options.env);
  if (request.options.background) {
    // Its own process group, so it outlives the call (an editor the person closes).
    const child = spawnProgram(executable, request.args, { cwd, env, stdio: "ignore", detached: true });
    return new Promise((resolve, reject) => {
      child.once("error", (cause) => reject(new EngineError("failed", `Couldn't start ${path.basename(executable)}: ${cause.message}`)));
      child.once("spawn", () => {
        child.unref();
        resolve({ started: true, pid: child.pid! });
      });
    });
  }
  const timeout = Math.min(Math.max(Number(request.options.timeoutMs) || DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawnProgram(executable, request.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const streams = { stdout: "", stderr: "" };
    let timedOut = false;
    const take = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output = (output + text).slice(-OUTPUT_MAX);
      streams[stream] = (streams[stream] + text).slice(-OUTPUT_MAX);
      const line = text.trim().split("\n").pop()?.trim();
      if (line && request.options.progress !== false) progress(line.slice(0, 300));
    };
    child.stdout!.on("data", take("stdout"));
    child.stderr!.on("data", take("stderr"));
    const stop = () => void killProgram(child);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeout);
    signal.addEventListener("abort", stop, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    };
    child.once("error", (cause) => {
      done();
      reject(new EngineError("failed", `Couldn't start ${path.basename(executable)}: ${cause.message}`));
    });
    child.once("close", (exitCode) => {
      done();
      if (signal.aborted) reject(new EngineError("cancelled", "Cancelled."));
      else resolve({ exitCode, output: timedOut ? `${output}\n(stopped after ${Math.round(timeout / 1000)} s)` : output, ...streams });
    });
  });
}
