// A game's own multiplayer rules (server/rules.ts, from defineGame or defineRealtimeGame): reading their shape for
// `omg multiplayer setup`, and running the game's tests of them for `omg multiplayer test`. The rules run in the
// players' browsers, never in the engine; here they load in a worker, so their top-level code doesn't run in the
// engine, a hang is cut off, and whatever they start ends with the worker.
//
// OhMyGame bundled them with esbuild first. Node 24 reads TypeScript itself (types stripped), so the worker imports
// the files as they are, with two of a bundler's habits: `./x.js` and `./x` find `./x.ts`, and `@ohmygame/game-sdk`'s
// rules entries (and the game's copy of them, before setup writes it) resolve to the engine's copy.
import { access } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { EngineError } from "../core/errors.ts";
import { packageFile } from "./sdk.ts";

/** Where a game keeps rules it writes itself, and tests of them. */
export const RULES_FILES = ["server/rules.ts", "server/rules.js", "server/rules.mjs"];
export const RULES_TEST_FILES = ["server/rules.test.ts", "server/rules.test.js", "server/rules.test.mjs"];
const INSPECT_MS = 10_000;
const TESTS_MS = 30_000;
const RULES_HELP =
  "The rules file must export default defineGame({ players, setup, moves }) for a turn-based game, or defineRealtimeGame({ players, setup, input, tick }) for a realtime one.";

/** What setup needs to know of a game's rules. */
export interface RulesShape {
  mode: "turn-based" | "realtime";
  players: { min: number; max: number };
  /** Realtime rules' tick. */
  tickMs?: number;
  /** Whether each player sees only their own view of the game. */
  playerView: boolean;
}

export interface RulesTestOutcome {
  name: string;
  ok: boolean;
  error?: string;
  ms: number;
}

const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { registerHooks } = require("node:module");
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(workerData.sdk, specifier)) return { url: workerData.sdk[specifier], shortCircuit: true };
    try {
      return next(specifier, context);
    } catch (error) {
      if (!/^\\.{1,2}\\//.test(specifier)) throw error;
      // The game's copy of the SDK, which setup writes after reading the rules.
      const copy = /(?:^|\\/)ohmygame\\/(define-game|testing)(?:\\.js)?$/.exec(specifier);
      if (copy) return { url: workerData.sdk["@ohmygame/game-sdk/" + (copy[1] === "define-game" ? "game" : "testing")], shortCircuit: true };
      for (const other of [specifier.replace(/\\.js$/, ".ts"), specifier + ".ts", specifier + ".js"]) {
        if (other === specifier) continue;
        try {
          return next(other, context);
        } catch {}
      }
      throw error;
    }
  },
});
const fail = (error) => parentPort.postMessage({ error: String((error && error.stack) || error) });
if (workerData.mode === "inspect") {
  Promise.all([import(workerData.file), import(workerData.sdk["@ohmygame/game-sdk/rules"])]).then(([module, { compileGame, tickMsOf }]) => {
    const rules = module.default ?? module.rules;
    const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
    const fn = (value) => typeof value === "function";
    if (!isRecord(rules) || !isRecord(rules.players) || !fn(rules.setup) || !(isRecord(rules.moves) || (fn(rules.tick) && fn(rules.input))))
      return parentPort.postMessage({ invalid: true });
    let adapter;
    try {
      adapter = compileGame(rules);
    } catch (error) {
      return parentPort.postMessage({ invalid: String(error && error.message) });
    }
    parentPort.postMessage({ shape: {
      mode: adapter.mode,
      players: { min: adapter.players.min, max: adapter.players.max },
      ...(adapter.mode === "realtime" ? { tickMs: tickMsOf(adapter) } : {}),
      playerView: fn(rules.playerView),
    } });
  }, fail);
} else {
  globalThis.__OHMYGAME_RULES_TESTS__ = { tests: [] };
  let current;
  process.on("unhandledRejection", (error) => parentPort.postMessage({ stray: current, error: String((error && error.message) || error) }));
  import(workerData.file).then(async () => {
    for (const { name, run } of globalThis.__OHMYGAME_RULES_TESTS__.tests) {
      current = name;
      parentPort.postMessage({ start: name });
      const started = Date.now();
      try {
        await run();
        await new Promise((resolve) => setImmediate(resolve));
        parentPort.postMessage({ done: { name, ok: true, ms: Date.now() - started } });
      } catch (error) {
        parentPort.postMessage({ done: { name, ok: false, error: String((error && error.message) || error), ms: Date.now() - started } });
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
    parentPort.postMessage({ finished: true });
  }, fail);
}
`;

/** The SDK's entries the rules and tests may import, as file URLs of the engine's copy. */
async function sdkEntries(): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const [spec, file] of [
    ["@ohmygame/game-sdk/game", "define-game.js"],
    ["@ohmygame/game-sdk/testing", "testing.js"],
    ["@ohmygame/game-sdk/rules", "rules.js"],
  ] as const) {
    const found = await packageFile(`@ohmygame/game-sdk/dist/${file}`);
    if (!found) throw new EngineError("unavailable", "This installation has no @ohmygame/game-sdk.");
    entries[spec] = pathToFileURL(found).href;
  }
  return entries;
}

/** The first of `files` the game has, as an absolute path. */
export async function firstFile(root: string, files: string[]): Promise<string | undefined> {
  for (const file of files) if (await access(path.join(root, file)).then(() => true, () => false)) return path.join(root, file);
  return undefined;
}

/** The worker's first lines of an error: where it happened, not Node's internals. */
const firstLines = (error: string) =>
  error
    .split("\n")
    .filter((line) => !/^\s+at (?:node:|.*\(node:)/.test(line))
    .slice(0, 6)
    .join("\n");

function startWorker(mode: "inspect" | "test", file: string, sdk: Record<string, string>): Worker {
  return new Worker(WORKER, { eval: true, workerData: { mode, file: pathToFileURL(file).href, sdk }, resourceLimits: { maxOldGenerationSizeMb: 256 }, stdout: true, stderr: true });
}

/** Loads the rules in a worker and reads their mode, seats and tick, checking them as a room would. */
export async function inspectRules(file: string, timeoutMs = INSPECT_MS): Promise<RulesShape> {
  const worker = startWorker("inspect", file, await sdkEntries());
  try {
    const message = await new Promise<{ shape?: RulesShape; invalid?: true | string; error?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new EngineError("failed", `${path.basename(file)} took longer than ${timeoutMs / 1000} seconds to load. Look for a loop that never ends in its top-level code.`)), timeoutMs);
      worker.once("message", (value) => (clearTimeout(timer), resolve(value)));
      worker.once("error", (error) => (clearTimeout(timer), reject(error)));
    });
    if (message.error) throw new EngineError("invalid_input", `${path.basename(file)} failed to load:\n${firstLines(message.error)}`);
    if (message.invalid) throw new EngineError("invalid_input", typeof message.invalid === "string" ? `${path.basename(file)}: ${message.invalid}` : RULES_HELP);
    return message.shape!;
  } finally {
    await worker.terminate();
  }
}

/** Runs a test file's tests in a worker, one after another; the rest are cut off after `timeoutMs` in all. */
export async function runRulesTests(file: string, timeoutMs = TESTS_MS): Promise<{ results: RulesTestOutcome[]; timedOut?: string }> {
  const worker = startWorker("test", file, await sdkEntries());
  const results: RulesTestOutcome[] = [];
  const pendingStray = new Map<string, string>();
  let current: string | undefined;
  let lastTest: string | undefined;
  let settled = false;
  try {
    return await new Promise((resolve, reject) => {
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => done(() => resolve({ results, timedOut: current ?? `(loading ${path.basename(file)})` })), timeoutMs);
      worker.on("message", (message: { start?: string; done?: RulesTestOutcome; finished?: true; stray?: string; error?: string }) => {
        if (message.start !== undefined) {
          current = message.start;
          lastTest = message.start;
        } else if (message.done) {
          const outcome = { ...message.done };
          const stray = pendingStray.get(outcome.name);
          if (stray !== undefined) {
            pendingStray.delete(outcome.name);
            if (outcome.ok) Object.assign(outcome, { ok: false, error: `unhandled rejection: ${stray}` });
          }
          results.push(outcome);
          current = undefined;
        } else if (message.stray !== undefined) {
          // An unhandled rejection during or after a test fails that test, even if it arrives before done.
          const targetName = message.stray ?? lastTest;
          const test = targetName ? [...results].reverse().find((result) => result.name === targetName) : undefined;
          if (test) {
            if (test.ok) Object.assign(test, { ok: false, error: `after it finished: ${message.error}` });
          } else if (targetName && !pendingStray.has(targetName)) {
            pendingStray.set(targetName, message.error ?? "unknown error");
          }
        } else if (message.finished) {
          done(() => resolve({ results }));
        } else if (message.error) {
          done(() => reject(new EngineError("invalid_input", `${path.basename(file)} failed to load:\n${firstLines(message.error!)}`)));
        }
      });
      worker.once("error", (error) => done(() => reject(error)));
      worker.once("exit", (code) => {
        if (!settled) done(() => reject(new EngineError("failed", `${path.basename(file)} exited before tests finished (code ${code}).`)));
      });
    });
  } finally {
    await worker.terminate();
  }
}
