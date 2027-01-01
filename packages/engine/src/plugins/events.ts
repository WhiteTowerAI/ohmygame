// What plugin pages hear (`{ omg: "subscribe", events }`): each of PLUGIN_EVENTS in the project it happened in, with
// its files relative to the project, put on the stream once as `plugin.event` for the web UI to pass on to the pages
// that asked. Of jobs, only those of entries that change something count: the pages call those that only read all
// the time, and they leave nothing to hear about.
import { type ChatFinishedEvent, type EngineEvent, type JobFinishedEvent, type PluginEventData } from "@omg/protocol";
import type { EntryCatalog } from "../core/catalog.ts";
import type { ModuleContext } from "../core/module.ts";
import { relativePath } from "../core/relative.ts";
import { findProject } from "../project/paths.ts";

/** Hears the engine's events and publishes those plugin pages may subscribe to. */
export function pluginEvents(options: {
  catalog: EntryCatalog;
  publish: ModuleContext["publish"];
  /** Returns the owning plugin name for a plugin-contributed entry, or undefined for built-in engine entries. */
  ownerOf?: (entryName: string) => { plugin: string; scopeKey?: string } | undefined;
}): (event: EngineEvent) => void {
  return (event) => {
    if (event.type !== "job.finished" && event.type !== "chat.finished") return;
    const type = event.type;
    let folder: string | undefined;
    let globalPluginOwner: string | undefined;
    let data: Record<string, unknown>;
    let files: string[] = [];
    if (type === "job.finished") {
      const job = event.data as JobFinishedEvent;
      const owned = options.ownerOf?.(job.entry);
      const descriptor = options.catalog.getForScope(job.entry, owned?.scopeKey)?.descriptor;
      if (descriptor?.risk === "read") return;
      if (descriptor?.scope === "global" && owned) globalPluginOwner = owned.plugin;
      folder = job.cwd;
      files = job.files ?? [];
      data = { entry: job.entry, status: job.status, ...(job.subject ? { subject: job.subject } : {}) };
    } else {
      const chat = event.data as ChatFinishedEvent;
      folder = chat.project;
      data = { chat: chat.chat };
    }
    if (!folder) {
      if (globalPluginOwner) {
        data.files = [];
        options.publish("plugin.event", { event: type, plugin: globalPluginOwner, data } satisfies PluginEventData);
      }
      return;
    }
    void findProject(folder).then((project) => {
      if (!project) {
        if (globalPluginOwner) {
          data.files = [];
          options.publish("plugin.event", { event: type, plugin: globalPluginOwner, data } satisfies PluginEventData);
        }
        return;
      }
      if (type === "job.finished") data.files = files.map((file) => relativePath(project, file)).filter((file) => file && !file.startsWith(".."));
      options.publish("plugin.event", { event: type, project, data } satisfies PluginEventData);
    }, () => {});
  };
}
