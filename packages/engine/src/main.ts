// `omg serve` runs this: `node main.ts serve [--home dir] [--port n] [--idle-timeout minutes]`.
import { mcpModule } from "./mcp/module.ts";
import { browserModule } from "./browser/module.ts";
import { searchModule } from "./search/module.ts";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { EngineRunningError, type RunningEngine, startEngine } from "./engine.ts";
import { builtInDefaults, Config } from "./core/config.ts";
import { DEFAULT_PORT } from "./core/listen.ts";
import { Telemetry } from "./core/telemetry.ts";
import { installedVersion, installRoot } from "./update/module.ts";
import { claudeDriver } from "./chat/claude.ts";
import { codexDriver } from "./chat/codex.ts";
import { piDriver } from "./chat/pi.ts";
import { pluginAgents } from "./chat/agents.ts";
import { canvasModule } from "./canvas/module.ts";
import { chatModule } from "./chat/module.ts";
import { fakeDriver } from "./chat/fake.ts";
import { imageModule } from "./image/module.ts";
import { generateModule } from "./generate/module.ts";
import { pluginsModule } from "./plugins/module.ts";
import { skillsModule } from "./skills/module.ts";
import { githubModule } from "./github/module.ts";
import { previewModule } from "./preview/module.ts";
import { projectModule } from "./project/module.ts";
import { providersModule } from "./providers/module.ts";
import { shareModule } from "./share/module.ts";

// Ignore broken stdio pipes (e.g. a closed parent pipe or console-less Windows host),
// so writes to stdout/stderr never trigger uncaughtException and exit the engine.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE" && error.code !== "EBADF") throw error;
  });
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    home: { type: "string" },
    port: { type: "string" },
    "idle-timeout": { type: "string" },
  },
});

if (positionals[0] !== "serve") {
  process.stderr.write("Usage: main.ts serve [--home <dir>] [--port <n>] [--idle-timeout <minutes>]\n");
  process.exit(2);
}

const home = values.home ?? (process.env.OMG_HOME || path.join(os.homedir(), ".ohmygame"));
const idleMinutes = Number(values["idle-timeout"] ?? 0);

// No top-level await: a CommonJS bundle (Node's single executables) must be able to run this.
async function main(): Promise<void> {
  const managed = process.send !== undefined;
  const testEntries = process.env.OMG_TEST_ENTRIES === "1";
  const config = new Config(home, builtInDefaults());
  const telemetry = new Telemetry({ home, config, version: installedVersion(installRoot()) });
  let running: RunningEngine | undefined;
  let shuttingDown = false;
  let crashing = false;
  const requestShutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      process.stderr.write(`[${new Date().toISOString()}] received ${signal} again; forcing exit\n`);
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
    shuttingDown = true;
    void running?.close("signal");
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => requestShutdown(signal));
  const onFatal = (kind: string, cause: unknown) => {
    if (crashing) return;
    crashing = true;
    const detail = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause);
    process.stderr.write(`[${new Date().toISOString()}] ${kind}: ${detail}\n`);
    telemetry.captureException(cause, { level: "fatal", mechanism: kind });
    if (!running) {
      void telemetry.flush(1_500).finally(() => process.exit(1));
      return;
    }
    void Promise.race([Promise.allSettled([running.close("crash"), telemetry.flush(1_500)]), new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref())]).finally(() => process.exit(1));
  };
  process.on("uncaughtException", (cause) => onFatal("uncaughtException", cause));
  process.on("unhandledRejection", (cause) => onFatal("unhandledRejection", cause));
  try {
    const engine = await startEngine({
      home,
      config,
      telemetry,
      port: values.port ? Number(values.port) : "last",
      // Everyone's engine on the same address, which the page keeps its choices for; test and dev homes pick their own.
      ...(path.resolve(home) === path.join(os.homedir(), ".ohmygame") ? { firstPort: DEFAULT_PORT } : {}),
      idleTimeoutMs: idleMinutes > 0 ? idleMinutes * 60_000 : undefined,
      testEntries,
      modules: [projectModule(), previewModule(), imageModule(), shareModule(), canvasModule(), pluginsModule(), skillsModule(), githubModule(), providersModule(), mcpModule(), searchModule(), browserModule(), generateModule(), chatModule({ drivers: { ...(testEntries ? { fake: fakeDriver } : {}), pi: piDriver(), claude: claudeDriver(), codex: codexDriver() }, more: pluginAgents })],
    });
    running = engine;
    process.stdout.write(`omg engine listening on ${engine.url} (home ${home})\n`);
    if (shuttingDown) void engine.close();
    if (managed) {
      if (!process.connected) void engine.close();
      else {
        process.once("disconnect", () => void engine.close());
        process.send?.(engine.url, (error) => { if (error) void engine.close(); });
      }
    }
    await engine.closed;
    if (crashing) process.exit(1);
    // Stopped for an update: the new package's omg starts its engine as this one ran (home, port, idle timeout), now
    // that this one has let go of the home. Its log goes where the CLI's autostart puts it.
    if (engine.relaunch) {
      mkdirSync(path.join(home, "run"), { recursive: true });
      const logFile = path.join(home, "run", "engine.log");
      try {
        if (statSync(logFile).size > 5 * 1024 * 1024) renameSync(logFile, `${logFile}.1`);
      } catch {
        // No previous log yet, or couldn't rotate.
      }
      const log = openSync(logFile, "a");
      const args = ["serve", "--home", path.resolve(home), ...(values.port ? ["--port", values.port] : []), ...(idleMinutes > 0 ? ["--idle-timeout", String(idleMinutes)] : [])];
      try {
        spawn(engine.relaunch, args, { cwd: process.cwd(), detached: true, stdio: ["ignore", "ignore", log], windowsHide: true }).unref();
      } finally {
        closeSync(log);
      }
    }
    process.exit(0);
  } catch (cause) {
    if (cause instanceof EngineRunningError) {
      process.stderr.write(`${cause.message}\n`);
      process.exit(3);
    }
    telemetry.captureException(cause, { level: "fatal", mechanism: "startup" });
    await telemetry.flush(1_500);
    throw cause;
  }
}

void main().catch((cause) => {
  const detail = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause);
  process.stderr.write(`[${new Date().toISOString()}] engine failed to start: ${detail}\n`);
  process.exit(1);
});
