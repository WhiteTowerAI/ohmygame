// The page the engine served talks to that engine, signed in by its cookie.
import { EngineClient } from "@omg/client";
import type { JobState } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";

export const engine = new EngineClient({ url: "" });

/** Opened on this computer, not from a paired device on the network. */
export function isLocal(): boolean {
  return location.hostname === "127.0.0.1" || location.hostname === "localhost";
}

/** A client for one project's entries: they act on the folder a call comes from. */
export function projectClient(root: string): EngineClient {
  return new EngineClient({ url: "", cwd: root });
}

export interface Project {
  name: string;
  root: string;
  missing: boolean;
  lastUsedAt: string;
  cover?: string;
}

export async function listProjects(): Promise<Project[]> {
  return ((await engine.run("project_list", {})).data as { projects: Project[] }).projects;
}

/** The address of a file in a known project, for <img> and links. */
export function fileUrl(root: string, file: string): string {
  const relative = file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
  return `/v1/files?${new URLSearchParams({ root, path: relative })}`;
}

const pageLoaded = new Promise<void>((resolve) => {
  if (document.readyState === "complete") resolve();
  else addEventListener("load", () => resolve(), { once: true });
});

/**
 * A second after the page has loaded, for what the first screen can do without (H3). The event stream holds one of the browser's six connections to the
 * engine for good; opened at once, it slows the first screen's pictures on a phone (H3).
 */
export const pageSettled = pageLoaded.then(() => new Promise<void>((resolve) => setTimeout(resolve, 1000)));

/** Generation jobs (paid entries) running now, kept current from the event stream; only those in `root` when given. */
export function useGenerating(paid: Set<string>, root?: string, onFinished?: (job: JobState) => void): JobState[] {
  const [jobs, setJobs] = useState(new Map<string, JobState>());
  const finished = useRef(onFinished);
  finished.current = onFinished;

  useEffect(() => {
    const controller = new AbortController();
    // Not every job: reading the project is a job too, and refreshing on those would never end.
    const mine = (job: Partial<JobState>) => paid.has(job.entry ?? "") && (!root || job.cwd === root || job.cwd?.startsWith(`${root}/`) === true);
    const update = (change: (next: Map<string, JobState>) => void) =>
      setJobs((current) => {
        const next = new Map(current);
        change(next);
        return next;
      });
    // No generators known yet (the catalog is still loading): nothing to show.
    if (!paid.size) return () => controller.abort();
    void (async () => {
      await pageSettled;
      if (controller.signal.aborted) return;
      const listed = (await engine.run("jobs_list", { running: true }).catch(() => undefined))?.data as { jobs: JobState[] } | undefined;
      const known = new Map((listed?.jobs ?? []).filter(mine).map((job) => [job.id, job]));
      setJobs(new Map(known));
      try {
        // The recent events replay first, so a job that finished meanwhile is dropped again.
        for await (const event of engine.events({ signal: controller.signal })) {
          const data = event.data as JobState;
          if (event.type === "job.started" && mine(data)) {
            known.set(data.id, { ...data, status: "running", startedAt: event.at });
            update((next) => next.set(data.id, known.get(data.id)!));
          } else if (event.type === "job.progress" && known.has(data.id)) {
            update((next) => next.has(data.id) && next.set(data.id, { ...next.get(data.id)!, progress: data.progress! }));
          } else if (event.type === "job.finished" && known.has(data.id)) {
            const job = known.get(data.id)!;
            known.delete(data.id);
            update((next) => next.delete(data.id));
            finished.current?.(job);
          }
        }
      } catch {
        // The engine stopped; the page finds out on its next call.
      }
    })();
    return () => controller.abort();
  }, [paid, root]);

  return [...jobs.values()];
}

/** The time now, updated every second while `on`, for running clocks. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "5 minutes ago", "yesterday", or "just now". */
export function ago(iso: string): string {
  const elapsed = Date.now() - Date.parse(iso);
  const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [unit, size] of UNITS) if (elapsed >= size) return format.format(-Math.floor(elapsed / size), unit);
  return "just now";
}
