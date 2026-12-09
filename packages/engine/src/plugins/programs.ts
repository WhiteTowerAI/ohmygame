// The programs a plugin may start (`programs` in omg-plugin.json), found and run by the engine for it: a plugin's
// own process can't start any. They run in the project's folder with this person's environment, minus the engine's
// own variables (OMG_*), and their output comes back as text, the end of it when long.
import { killProgram, programIn, spawnProgram } from "../core/process.ts";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { pluginProgram } from "../chat/agents.ts";
import type { Program } from "./manifest.ts";
import type { ExecAnswer, ExecRequest } from "./runner.ts";

const OUTPUT_MAX = 40_000;
/** The places in "find" that aren't on this computer before OhMyGame or the plugin put them there. */
export const NODE = "@node";
export const DATA = "@data/";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 30 * 60_000;

const runnable = (file: string) => {
  try {
    // Windows has no execute bit: a file is a program by its extension (programIn).
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** Newest first: editors installed side by side are named by version (`2022.3.10f1`, `UE_5.4`). */
const newestFirst = (a: string, b: string) => b.localeCompare(a, "en", { numeric: true });

/** The folders and files a path with `*` in some of its parts names, newest first in each such part. */
function expand(pattern: string): string[] {
  const [first, ...parts] = pattern.split(process.platform === "win32" ? /[\\/]/ : "/");
  // `C:` alone names that drive's current folder; a pattern means its root.
  let found = [first === "" ? "/" : process.platform === "win32" && /^[a-z]:$/i.test(first!) ? `${first}\\` : first!];
  for (const part of parts) {
    if (!part.includes("*")) {
      found = found.map((place) => path.join(place, part));
      continue;
    }
    const match = new RegExp(`^${part.split("*").map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    found = found.flatMap((place) => {
      try {
        return readdirSync(place).filter((name) => match.test(name) && !name.startsWith(".")).sort(newestFirst).map((name) => path.join(place, name));
      } catch {
        return [];
      }
    });
  }
  return found;
}

/**
 * Every one of the program's places that is there, in the order `find` lists them: names on the PATH, then paths.
 * A `*` in a path's part matches any name there (`/Applications/Unity/Hub/Editor/*\/Unity.app/…`), newest first, so
 * a plugin can pick the version a project needs. `@node` is the Node that runs OhMyGame (for a tool written in
 * JavaScript, which needs no Node of the person's), and `@data/<path>` a program the plugin downloaded into its own
 * folder `data`.
 */
export function findPrograms(program: Program, data?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const folders = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  // On Windows `…/bin/editor` names editor.exe or editor.cmd.
  const named = (file: string) => programIn(path.dirname(file), path.basename(file), env) ?? file;
  const found: string[] = [];
  for (const place of program.find) {
    if (place === NODE) {
      found.push(process.execPath);
      continue;
    }
    if (place.startsWith(DATA)) {
      const file = data && named(path.join(data, place.slice(DATA.length)));
      if (file?.startsWith(`${data}${path.sep}`) && runnable(file)) found.push(file);
      continue;
    }
    if (!place.includes("/")) {
      const first = folders.map((folder) => programIn(folder, place, env)).find((file) => file !== undefined && runnable(file));
      if (first) found.push(first);
      continue;
    }
    const file = place.startsWith("~/") ? path.join(os.homedir(), place.slice(2)) : place;
    if (path.isAbsolute(file)) found.push(...(file.includes("*") ? expand(file) : [file]).map(named).filter(runnable));
  }
  return [...new Set(found)];
}

/** A plugin's program as its manifest says, with the place the person pointed to (`plugin_program`) looked at first. */
export function programOf(home: string, plugin: string, name: string, program: Program): Program {
  const pointed = pluginProgram(home, plugin, name);
  // As a path, on Windows too, where a place without "/" is a name on the PATH.
  return pointed ? { ...program, find: [pointed.split(path.sep).join("/"), ...program.find] } : program;
}

/** The first of the program's places that is there. */
export function findProgram(program: Program, data?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return findPrograms(program, data, env)[0];
}

/** This person's environment without the engine's own variables, plus the run's. */
export function environment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  for (const name of Object.keys(extra)) if (!name || /[=\0]/.test(name) || name.startsWith("OMG_")) throw new EngineError("invalid_input", `host.run: ${name} can't be set`);
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OMG_")));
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
