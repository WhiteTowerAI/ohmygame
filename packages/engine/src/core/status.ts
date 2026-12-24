import type { ChatStatusEvent, TelemetryStatus, UpdateActivityStatus, UpdateCheckStatus } from "@omg/protocol";
import { Type } from "typebox";
import { defineEntry, type Entry } from "./entry.ts";
import type { Jobs } from "./jobs.ts";

export interface CoreOptions {
  version: string;
  startedAt: number;
  jobs: Jobs;
  /** Stops the engine after the current response is sent. */
  stop: () => void;
  /** Canonical Node path when running inside a self-contained macOS `.app` bundle. */
  desktopRuntime?: string;
  /** A newer version found for this installed package, if any. */
  update?: () => string | undefined;
  /** That version, when it is downloaded and waits to be put in place. */
  downloaded?: () => string | undefined;
  /** Latest update check status. */
  updateCheck?: () => UpdateCheckStatus;
  /** Active update download/install phase, if any. */
  updateActivity?: () => UpdateActivityStatus | undefined;
  /** Number of running engine-managed background processes (such as plugin `host.process` workers). */
  activeProcesses?: () => number;
  /** Current telemetry opt-in state and build-configured endpoints for frontends. */
  telemetry?: () => TelemetryStatus;
  /** Chats currently working or waiting on the person, with canonical project roots. */
  activeChats?: () => ChatStatusEvent[];
}

/** Running jobs other than the caller's own. */
export function othersRunning(jobs: Jobs, self: string | undefined): number {
  return jobs.list().filter((job) => job.status === "running" && job.id !== self).length;
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** True unless `OMG_SHARE_HEALTH_BANNER` explicitly disables degraded-share recovery banners (`0`, `false`, `off`, `no`). */
export function shareHealthBannerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OMG_SHARE_HEALTH_BANNER?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

/** The engine's own entries: what it is doing, its jobs, and stopping it. */
export function coreEntries(options: CoreOptions): Entry[] {
  return [
    defineEntry({
      name: "status",
      command: ["status"],
      summary: "Show the engine, its jobs and the folder you are in",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run(_input, context) {
        const running = othersRunning(options.jobs, context.jobId);
        const processesRunning = options.activeProcesses?.() ?? 0;
        const activeChats = options.activeChats?.() ?? [];
        const update = options.update?.();
        const downloaded = options.downloaded?.();
        const updateCheck = options.updateCheck?.();
        const updateActivity = options.updateActivity?.();
        const data = {
          engineVersion: options.version,
          ...(update ? { updateAvailable: update } : {}),
          ...(downloaded ? { updateDownloaded: downloaded } : {}),
          ...(updateCheck ? { updateCheck } : {}),
          ...(updateActivity ? { updateActivity } : {}),
          pid: process.pid,
          platform: process.platform,
          ...(options.desktopRuntime ? { desktopRuntime: options.desktopRuntime } : {}),
          uptimeMs: Date.now() - options.startedAt,
          jobsRunning: running,
          ...(processesRunning ? { processesRunning } : {}),
          ...(activeChats.length ? { activeChats } : {}),
          home: context.home,
          cwd: context.cwd ?? null,
          ...(options.telemetry ? { telemetry: options.telemetry() } : {}),
          ...(shareHealthBannerEnabled() ? {} : { shareHealthBanner: false }),
        };
        const lines = [
          `Engine ${options.version} · pid ${process.pid} · up ${duration(data.uptimeMs)}`,
          `Jobs running: ${running}`,
          ...(processesRunning ? [`Plugin processes running: ${processesRunning}`] : []),
          `Home: ${context.home}`,
          ...(context.cwd ? [`Folder: ${context.cwd}`] : []),
          ...(update ? [`omg ${update} is available: omg update`] : []),
        ];
        return { text: lines.join("\n"), data };
      },
    }),
    defineEntry({
      name: "jobs_list",
      command: ["jobs"],
      summary: "List running and recent jobs",
      risk: "read",
      scope: "global",
      input: Type.Object({
        running: Type.Optional(Type.Boolean({ description: "Only jobs still running" })),
        limit: Type.Integer({ minimum: 1, maximum: 200, default: 20, description: "How many to list" }),
      }),
      async run(input) {
        // Summaries only: a job's result can be large, and this job is in the list itself.
        const jobs = options.jobs
          .list()
          .filter((job) => !input.running || job.status === "running")
          .slice(0, input.limit)
          .map(({ result: _result, error: _error, ...summary }) => summary);
        const text = jobs.length
          ? jobs.map((job) => `${job.id}  ${job.status.padEnd(9)}  ${job.entry}${job.subject ? `  "${job.subject}"` : ""}${job.progress?.message ? `  ${job.progress.message}` : ""}`).join("\n")
          : input.running ? "No jobs running." : "No jobs yet.";
        return { text, data: { jobs } };
      },
    }),
    defineEntry({
      name: "engine_stop",
      command: ["stop"],
      agents: false,
      localOnly: true,
      summary: "Stop the engine; running jobs are cancelled",
      description: "Stops the engine process. The next command that needs it starts it again.",
      risk: "write",
      scope: "global",
      input: Type.Object({}),
      async run(_input, context) {
        const running = othersRunning(options.jobs, context.jobId);
        setImmediate(options.stop);
        return { text: running ? `Stopping the engine and cancelling ${running} running job${running === 1 ? "" : "s"}.` : "Stopping the engine.", data: { cancelled: running } };
      },
    }),
  ];
}
