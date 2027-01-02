// The programs a plugin may start (`programs` in omg-plugin.json), found and run by the engine for it: a plugin's
// own process can't start any. They run in the project's folder with this person's environment, minus the engine's
// own variables (OMG_*), and their output comes back as text, the end of it when long.
import { isInsidePath } from "../core/relative.ts";
import { envValue, inheritedPath, killProcessTree, mergeEnv, normalizeWindowsDrives, onPath, programAt, refreshUserPath, runnable, spawnProgram, windowsAppPath, windowsFixedDrives } from "../core/process.ts";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { MAX_PROGRESS_MESSAGE } from "../core/jobs.ts";
import { createTerminalLineStream, sliceTail } from "../core/redact.ts";
import { pluginProgram } from "../chat/agents.ts";
import type { Program } from "./manifest.ts";
import type { ExecAnswer, ExecRequest } from "./runner.ts";

/** A plugin program with an optional explicit user-configured override path (never drive-expanded or globbed). */
export type ResolvedProgram = Program & { pointed?: string };

export interface FindProgramOptions {
  drives?: readonly string[];
  appPaths?: ReadonlyMap<string, string>;
  /** Stop as soon as the first runnable binary is found (used by `findProgram`). */
  firstOnly?: boolean;
}

const OUTPUT_MAX = 40_000;
/** The places in "find" that aren't on this computer before OhMyGame or the plugin put them there. */
export const NODE = "@node";
export const DATA = "@data/";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 30 * 60_000;
const WINDOWS_EXT = /\.(?:exe|cmd|bat|com)$/i;
const WINDOWS_ENV = /%([A-Za-z0-9_()]+)%/;
const WINDOWS_ENV_ALL = /%([A-Za-z0-9_()]+)%/g;

/** Newest first: editors installed side by side are named by version (`2022.3.10f1`, `UE_5.4`). */
const newestFirst = (a: string, b: string) => b.localeCompare(a, "en", { numeric: true, sensitivity: "base" });

/** Regex matching a single wildcard segment (`*`); case-insensitive on Windows. */
function wildcardRegex(part: string, platform: NodeJS.Platform): RegExp {
  return new RegExp(
    `^${part.split("*").map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`,
    platform === "win32" ? "i" : "",
  );
}

/** Expands `%VAR%` placeholders on Windows using `env` (case-insensitively); returns undefined if any referenced variable is unset. */
function expandEnv(place: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32" || !WINDOWS_ENV.test(place)) return place;
  let missing = false;
  const expanded = place.replace(WINDOWS_ENV_ALL, (_match, name: string) => {
    const value = envValue(env, name, platform);
    if (!value) {
      missing = true;
      return "";
    }
    return value;
  });
  return missing ? undefined : expanded;
}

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
function expand(pattern: string, platform: NodeJS.Platform, readDir: (dir: string) => string[] | null): string[] {
  const unc = platform === "win32" ? /^([\\/]{2}[^\\/]+[\\/][^\\/]+)(.*)$/.exec(pattern) : null;
  let found: string[];
  let parts: string[];
  if (unc) {
    found = [unc[1]!];
    parts = unc[2]!.split(/[\\/]/);
  } else {
    const [first, ...rest] = pattern.split(platform === "win32" ? /[\\/]/ : "/");
    // `C:` alone names that drive's current folder; a pattern means its root.
    found = [first === "" ? "/" : platform === "win32" && /^[a-z]:$/i.test(first!) ? `${first}\\` : first!];
    parts = rest;
  }
  for (const part of parts) {
    if (!part) continue;
    if (!part.includes("*")) {
      found = found.map((place) => path.join(place, part));
      continue;
    }
    const match = wildcardRegex(part, platform);
    found = found.flatMap((place) => {
      const entries = readDir(place);
      if (!entries) return [];
      return entries.filter((name) => match.test(name) && !name.startsWith(".")).sort(newestFirst).map((name) => path.join(place, name));
    });
  }
  return found;
}

/**
 * Every one of the program's places that is there, in the order `find` lists them: explicit user override, names on
 * the PATH (including `*` wildcards and Windows Registry `App Paths`), then paths (with `%VAR%` expanded and `C:/`
 * templates expanded across local fixed drives on Windows). A `*` in a name or path part matches any file/folder there
 * (`/Applications/Unity/Hub/Editor/*\/Unity.app/…`, `Godot_v*_win64.exe`), newest first, so a plugin can pick the
 * version a project needs. `@node` is the Node that runs OhMyGame (for a tool written in JavaScript, which needs no
 * Node of the person's), and `@data/<path>` a program the plugin downloaded into its own folder `data`.
 */
export function findPrograms(
  program: ResolvedProgram,
  data?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  options: FindProgramOptions = {},
): string[] {
  const useLive = env === process.env && platform === process.platform;
  if (useLive && platform === "win32") void refreshUserPath();
  const drives =
    options.drives ??
    (platform === "win32"
      ? useLive && windowsFixedDrives().length
        ? windowsFixedDrives()
        : [(envValue(env, "SystemDrive", "win32") ?? "C:").slice(0, 2)]
      : []);
  const homeDir = (platform === "win32" ? envValue(env, "USERPROFILE", platform) : env.HOME) || os.homedir();
  const seen = new Set<string>();
  const found: string[] = [];
  const dirCache = new Map<string, string[] | null>();
  const readDir = (dir: string): string[] | null => {
    let entries = dirCache.get(dir);
    if (entries === undefined) {
      try {
        entries = readdirSync(dir);
      } catch {
        entries = null;
      }
      dirCache.set(dir, entries);
    }
    return entries;
  };
  const firstOnly = Boolean(options.firstOnly);
  const add = (file: string | undefined) => {
    if (!file) return;
    const key = platform === "win32" ? file.toLowerCase() : file;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(file);
  };
  if (program.pointed) {
    add(programAt(program.pointed, env, platform));
    if (firstOnly && found.length) return found;
  }
  for (const place of program.find) {
    if (firstOnly && found.length) return found;
    if (place === NODE) {
      add(process.execPath);
      continue;
    }
    if (place.startsWith(DATA)) {
      const file = data && programAt(path.join(data, place.slice(DATA.length)), env, platform);
      if (file && isInsidePath(data, file)) add(file);
      continue;
    }
    if (platform !== "win32" && WINDOWS_EXT.test(place)) continue;
    if (!place.includes("/") && !place.includes("\\")) {
      if (place.includes("*")) {
        if (useLive) void refreshUserPath();
        const rawPath = useLive ? inheritedPath() : envValue(env, "PATH", platform);
        const dirs = (rawPath ?? "")
          .split(platform === "win32" ? ";" : ":")
          .map((entry) => (platform === "win32" ? entry.trim().replace(/^"(.*)"$/, "$1") : entry))
          .filter(Boolean);
        const match = wildcardRegex(place, platform);
        for (const dir of dirs) {
          const entries = readDir(dir);
          if (!entries) continue;
          for (const name of entries.filter((entry) => match.test(entry) && !entry.startsWith(".")).sort(newestFirst)) {
            const candidate = path.join(dir, name);
            if (runnable(candidate, env, platform)) {
              add(candidate);
              if (firstOnly && found.length) return found;
            }
          }
        }
        continue;
      }
      add(onPath(place, env, { accept: (file) => runnable(file, env, platform), platform }));
      if (firstOnly && found.length) return found;
      if (platform === "win32" && (options.appPaths || useLive)) {
        const registered = windowsAppPath(place, options.appPaths);
        if (registered) add(programAt(registered, env, platform));
      }
      continue;
    }
    const expanded = expandEnv(place, env, platform);
    if (!expanded) continue;
    const file = expanded.startsWith("~/") ? path.join(homeDir, expanded.slice(2)) : expanded;
    // On Windows, Node treats POSIX `/usr/bin/...` as drive-relative absolute; require a drive letter or UNC share.
    const isAbs =
      platform === "win32" && process.platform === "win32"
        ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(file)
        : path.isAbsolute(file);
    if (isAbs) {
      const patterns = platform === "win32" && /^c:[\\/]/i.test(place) ? expandWindowsDrives(file, drives) : [file];
      for (const pattern of patterns) {
        for (const candidate of pattern.includes("*") ? expand(pattern, platform, readDir) : [pattern]) {
          add(programAt(candidate, env, platform));
          if (firstOnly && found.length) return found;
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
  platform: NodeJS.Platform = process.platform,
  options: FindProgramOptions = {},
): string | undefined {
  return findPrograms(program, data, env, platform, { ...options, firstOnly: true })[0];
}

/**
 * Environment variables that plugins may not set on spawned host programs: dynamic-loader / runtime-injection hooks,
 * shell startup hooks, Windows command-interpreter overrides, and proxy settings owned by OhMyGame's engine config.
 */
const BLOCKED_PLUGIN_ENV = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "LD_PRELOAD",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_FALLBACK_FRAMEWORK_PATH",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "RUBYOPT",
  "RUBYLIB",
  "PERL5OPT",
  "PERL5LIB",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "IFS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "HOME",
  "USERPROFILE",
  "GIT_SSH_COMMAND",
  "GIT_PROXY_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_COUNT",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "COMSPEC",
  "PATHEXT",
]);

/** This person's environment without the engine's own variables, plus the run's. */
export function environment(
  extra: Record<string, string> = {},
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  for (const [name, value] of Object.entries(extra)) {
    const upper = name.toUpperCase();
    if (!name || /[=\0]/.test(name) || upper.startsWith("OMG_") || BLOCKED_PLUGIN_ENV.has(upper))
      throw new EngineError("invalid_input", `host.run: ${name} can't be set`);
    if (typeof value !== "string" || value.includes("\0")) throw new EngineError("invalid_input", `host.run: ${name} has an invalid value`);
  }
  return mergeEnv(base, extra, { platform, omit: (_, upper) => upper.startsWith("OMG_") });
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
    const child = spawnProgram(executable, request.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let output = "";
    const streams = { stdout: "", stderr: "" };
    const reportProgress = request.options.progress !== false;
    let seq = 0;
    let latestProgress = "";
    const makeLineStream = () =>
      createTerminalLineStream({
        maxLineChars: MAX_PROGRESS_MESSAGE,
        onLine: (line) => {
          const trimmed = line.trim();
          if (trimmed) latestProgress = trimmed;
        },
      });
    const lineStreams = reportProgress ? { stdout: makeLineStream(), stderr: makeLineStream() } : undefined;
    const rawDecoders = reportProgress ? undefined : { stdout: new TextDecoder("utf-8"), stderr: new TextDecoder("utf-8") };
    let timedOut = false;
    let stopping: Promise<void> | undefined;
    const appendRaw = (stream: "stdout" | "stderr", text: string) => {
      if (!text) return;
      output = sliceTail(output + text, OUTPUT_MAX);
      streams[stream] = sliceTail(streams[stream] + text, OUTPUT_MAX);
    };
    const record = (stream: "stdout" | "stderr", chunk: Buffer) => {
      if (!lineStreams) {
        appendRaw(stream, rawDecoders![stream].decode(chunk, { stream: true }));
        return;
      }
      latestProgress = "";
      appendRaw(stream, lineStreams[stream].push(chunk, ++seq));
      if (latestProgress) progress(latestProgress);
    };
    child.stdout!.on("data", (chunk: Buffer) => record("stdout", chunk));
    child.stderr!.on("data", (chunk: Buffer) => record("stderr", chunk));
    const stop = () => {
      stopping ??= killProcessTree(child);
    };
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
      if (lineStreams) {
        const flushed: Array<{ seq: number; text: string }> = [];
        for (const stream of ["stdout", "stderr"] as const) {
          appendRaw(
            stream,
            lineStreams[stream].flush((line, lineSeq) => {
              const trimmed = line.trim();
              if (trimmed) flushed.push({ seq: lineSeq, text: trimmed });
            }),
          );
        }
        if (flushed.length) {
          flushed.sort((a, b) => a.seq - b.seq);
          for (const item of flushed) progress(item.text);
        }
      } else {
        for (const stream of ["stdout", "stderr"] as const) appendRaw(stream, rawDecoders![stream].decode());
      }
      const finish = () => {
        if (signal.aborted) reject(new EngineError("cancelled", "Cancelled."));
        else resolve({ exitCode, output: timedOut ? `${output}\n(stopped after ${Math.round(timeout / 1000)} s)` : output, ...streams });
      };
      if (stopping) void stopping.finally(finish);
      else finish();
    });
  });
}
