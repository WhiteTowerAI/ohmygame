// Plugins hearing what happens in a project: on each of PLUGIN_EVENTS, the entry a manifest's "on" names for it runs
// in the project it happened in, as a job the pages list. job.finished is for entries that change something: those that
// only read are many (the pages call them all the time) and leave nothing to hear about. It only hears: OhMyGame doesn't wait for it, and nothing it
// returns changes what happened. One run at a time for each plugin, project and event; those that come meanwhile run
// once after it. Its own job finishing wakes no plugin's "on", and a chat turn that ends while its chat.finished entry
// runs (one it may have sent) doesn't wake it again. An entry that `omg plugin check` says can't hear (it spends,
// publishes or isn't a project's) doesn't run.
import type { ChatFinishedEvent, EngineEvent, JobFinishedEvent, PluginEvent } from "@omg/protocol";
import { PLUGIN_EVENTS } from "@omg/protocol";
import path from "node:path";
import type { EntryCatalog } from "../core/catalog.ts";
import type { ModuleContext } from "../core/module.ts";
import { findProject } from "../project/paths.ts";
import { withDefaults } from "./host.ts";
import { entryPrefix, type Manifest } from "./manifest.ts";

/** What an event's entry gets as input: which event, and what about it. Files are relative to the project. */
export interface PluginEventInput {
  event: PluginEvent;
  data: Record<string, unknown>;
}

const isPluginEvent = (type: string): type is PluginEvent => (PLUGIN_EVENTS as readonly string[]).includes(type);

/** Hears the engine's events and runs the plugins' entries for them; `plugins` are the loaded ones' manifests. */
export function pluginEvents(options: { home: string; catalog: EntryCatalog; plugins: () => Iterable<[string, Manifest]>; job: ModuleContext["job"]; log(message: string): void }): (event: EngineEvent) => void {
  const running = new Set<string>();
  const again = new Map<string, () => void>();

  const run = (key: string, entryName: string, project: string, input: PluginEventInput) => {
    const entry = options.catalog.get(entryName);
    if (!entry || (entry.descriptor.risk !== "read" && entry.descriptor.risk !== "write") || entry.descriptor.scope !== "project") return;
    const given = withDefaults(entry.schema as unknown as Record<string, unknown>, input);
    try {
      options.catalog.validate(entry, given);
    } catch (cause) {
      options.log(`${entryName} can't take ${input.event}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    running.add(key);
    const finish = () => {
      running.delete(key);
      const next = again.get(key);
      again.delete(key);
      next?.();
    };
    try {
      options.job(entryName, { cwd: project, subject: input.event }, async (signal) => {
        try {
          return await entry.run(given as never, { home: options.home, cwd: project, signal, progress: () => {} });
        } finally {
          finish();
        }
      });
    } catch (cause) {
      // The engine takes no new work now (an update is going in).
      options.log(`${entryName} didn't run on ${input.event}: ${cause instanceof Error ? cause.message : String(cause)}`);
      finish();
    }
  };

  return (event) => {
    if (!isPluginEvent(event.type)) return;
    const type = event.type;
    const plugins = [...options.plugins()].filter(([, manifest]) => manifest.on?.[type]);
    if (!plugins.length) return;
    let folder: string | undefined;
    let about: Record<string, unknown>;
    if (type === "job.finished") {
      const data = event.data as JobFinishedEvent;
      // The job an event's entry ran isn't heard again, or two plugins could wake each other forever. (What it calls
      // with host.call runs inside it, as no job of its own.)
      const handlers = new Set([...options.plugins()].flatMap(([name, manifest]) => Object.values(manifest.on ?? {}).map((entry) => `${entryPrefix(name)}_${entry}`)));
      if (handlers.has(data.entry)) return;
      // What only read changed nothing: the pages read the project all the time.
      if (options.catalog.get(data.entry)?.descriptor.risk === "read") return;
      folder = data.cwd;
      about = { entry: data.entry, status: data.status, ...(data.subject ? { subject: data.subject } : {}), files: data.files ?? [] };
    } else {
      const data = event.data as ChatFinishedEvent;
      folder = data.project;
      about = { chat: data.chat };
    }
    if (!folder) return;
    void findProject(folder).then((project) => {
      if (!project) return;
      const data = Array.isArray(about.files) ? { ...about, files: (about.files as string[]).map((file) => path.relative(project, file).split(path.sep).join("/")) } : about;
      for (const [name, manifest] of plugins) {
        const entryName = `${entryPrefix(name)}_${manifest.on![type]!}`;
        const key = `${name}\0${type}\0${project}`;
        const start = () => run(key, entryName, project, { event: type, data });
        if (!running.has(key)) start();
        else if (type !== "chat.finished") again.set(key, start);
      }
    }, () => {});
  };
}
