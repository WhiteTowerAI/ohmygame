// The page the engine served talks to that engine, signed in by its cookie.
import { EngineClient } from "@omg/client";
import { type EngineEvent, type JobState, WEB_HEADER } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";
import { language, t } from "./i18n.ts";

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
  /** Its own icon (`omg project icon`): the sidebar shows it before the cover. */
  icon?: string;
  /** The library icon and background it chose (`omg project icon --symbol`). */
  symbol?: { icon?: string; tone?: number };
  /** It makes a plugin (a plugin project). */
  plugin?: true;
}

/** Sends a file to the engine (PUT /v1/uploads) and returns where it keeps it, for an entry such as `project_new --from`. */
export async function upload(body: Blob, name?: string): Promise<string> {
  // The name keeps the file's kind (its extension) for the entry that takes it.
  const response = await fetch(`/v1/uploads${name ? `?${new URLSearchParams({ name })}` : ""}`, { method: "PUT", headers: { [WEB_HEADER]: "1" }, body });
  const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: { message?: string } };
  if (!response.ok || !answer.path) throw new Error(answer.error?.message ?? `${response.status}`);
  return answer.path;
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

const listeners = new Set<(event: EngineEvent) => void>();
const seen: EngineEvent[] = [];
let following = false;

/** Engine events from now on, without the ones already seen. Returns a function that stops listening. */
export function onNewEvents(listener: (event: EngineEvent) => void): () => void {
  let live = false;
  const stop = onEvents((event) => live && listener(event));
  live = true;
  return stop;
}

/**
 * Engine events: the ones the page has seen first (from the engine's recent ones on), then each as it comes. The
 * whole page shares one stream, from a second after load (H3). It ends with the engine; the page finds out on its
 * next call. Returns a function that stops listening.
 */
export function onEvents(listener: (event: EngineEvent) => void): () => void {
  for (const event of seen) listener(event);
  listeners.add(listener);
  if (!following) {
    following = true;
    void (async () => {
      await pageSettled;
      try {
        for await (const event of engine.events()) {
          seen.push(event);
          if (seen.length > 2_000) seen.shift();
          // A copy: a listener added by another one gets this event from the replay, not twice.
          for (const each of Array.from(listeners)) each(event);
        }
      } catch {
        // The engine stopped.
      }
    })();
  }
  return () => listeners.delete(listener);
}

/** Generation jobs (paid entries) running now, kept current from the event stream; only those in `root` when given. */
export function useGenerating(paid: Set<string>, root?: string, onFinished?: (job: JobState) => void): JobState[] {
  const [jobs, setJobs] = useState(new Map<string, JobState>());
  const finished = useRef(onFinished);
  finished.current = onFinished;

  useEffect(() => {
    let stopped = false;
    let stop = () => {};
    // Not every job: reading the project is a job too, and refreshing on those would never end.
    const mine = (job: Partial<JobState>) => paid.has(job.entry ?? "") && (!root || job.cwd === root || job.cwd?.startsWith(`${root}/`) === true);
    const update = (change: (next: Map<string, JobState>) => void) =>
      setJobs((current) => {
        const next = new Map(current);
        change(next);
        return next;
      });
    // No generators known yet (the catalog is still loading): nothing to show.
    if (!paid.size) return;
    void (async () => {
      await pageSettled;
      if (stopped) return;
      const listed = (await engine.run("jobs_list", { running: true }).catch(() => undefined))?.data as { jobs: JobState[] } | undefined;
      if (stopped) return;
      const known = new Map((listed?.jobs ?? []).filter(mine).map((job) => [job.id, job]));
      setJobs(new Map(known));
      // The events seen so far come first, so a job that finished meanwhile is dropped again.
      stop = onEvents((event) => {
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
      });
    })();
    return () => {
      stopped = true;
      stop();
    };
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

/** "4m ago", "Just now", or the date after a week: as OhMyGame's project cards say it (project-card.tsx projectTime). */
export function ago(value: string, now = new Date()): string {
  const at = new Date(value);
  const elapsed = now.getTime() - at.getTime();
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return t("projectCard.editedJustNow");
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return t("projectCard.editedMinutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("projectCard.editedHours", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("projectCard.editedDays", { count: days });
  return at.toLocaleDateString(language(), { month: "short", day: "numeric", ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}
