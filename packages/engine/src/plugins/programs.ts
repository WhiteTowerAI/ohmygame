// The programs a plugin may start (`programs` in omg-plugin.json), found and run by the engine for it: a plugin's
// own process can't start any. They run in the project's folder with this person's environment, minus the engine's
// own variables (OMG_*), and their output comes back as text, the end of it when long.
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../errors.ts";
import type { Program } from "./manifest.ts";
import type { ExecAnswer, ExecRequest } from "./runner.ts";

const OUTPUT_MAX = 40_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 30 * 60_000;

const runnable = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The first of the program's places that is there: names on the PATH, then paths. */
export function findProgram(program: Program, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const folders = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const place of program.find) {
    if (!place.includes("/")) {
      const found = folders.map((folder) => path.join(folder, place)).find(runnable);
      if (found) return found;
    } else {
      const file = place.startsWith("~/") ? path.join(os.homedir(), place.slice(2)) : place;
      if (path.isAbsolute(file) && runnable(file)) return file;
    }
  }
  return undefined;
}

/** This person's environment without the engine's own variables, plus the run's. */
function environment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  for (const name of Object.keys(extra)) if (!name || /[=\0]/.test(name) || name.startsWith("OMG_")) throw new EngineError("invalid_input", `host.run: ${name} can't be set`);
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OMG_")));
  return { ...own, ...extra };
}

/** Runs `executable` in `cwd` until it exits (or the time runs out, or the call is cancelled), or starts it in the background. */
export function runProgram(executable: string, request: ExecRequest, cwd: string, signal: AbortSignal, progress: (line: string) => void): Promise<ExecAnswer> {
  const env = environment(request.options.env);
  if (request.options.background) {
    // Its own process group, so it outlives the call (an editor the person closes).
    const child = spawn(executable, request.args, { cwd, env, stdio: "ignore", detached: true });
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
    const child = spawn(executable, request.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const take = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output = (output + text).slice(-OUTPUT_MAX);
      const line = text.trim().split("\n").pop()?.trim();
      if (line) progress(line.slice(0, 300));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const stop = () => child.kill();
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
      else resolve({ exitCode, output: timedOut ? `${output}\n(stopped after ${Math.round(timeout / 1000)} s)` : output });
    });
  });
}
