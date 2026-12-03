import { lstatSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { CanvasSyncScope } from "../shared/canvas-workspace.js";
import { isProjectMediaPath, PROJECT_DATA_DIRECTORY } from "../shared/project-layout.js";

type Listener = (changed: CanvasSyncScope[]) => void;
const all: CanvasSyncScope[] = ["workspace", "board", "jobs"];

/** Share native watches between windows. Events invalidate snapshots, so a batch only needs each scope once. */
export function createCanvasWatches() {
  const projects = new Map<string, { listeners: Set<Listener>; close: () => void }>();
  return (workspace: string, listener: Listener) => {
    let project = projects.get(workspace);
    if (!project) {
      const listeners = new Set<Listener>();
      const close = watchWorkspace(workspace, (changed) => {
        for (const notify of listeners) notify(changed);
      });
      project = { listeners, close };
      projects.set(workspace, project);
    }
    project.listeners.add(listener);
    // Snapshot after subscribing also covers changes made while no window was connected.
    listener(all);
    return () => {
      if (!project.listeners.delete(listener) || project.listeners.size) return;
      project.close();
      projects.delete(workspace);
    };
  };
}

function watchWorkspace(workspace: string, notify: Listener) {
  const watches = new Map<string, FSWatcher>();
  const pending = new Set<CanvasSyncScope>();
  let timer: NodeJS.Timeout | undefined;
  function changed(...scopes: CanvasSyncScope[]) {
    for (const scope of scopes) pending.add(scope);
    timer ??= setTimeout(() => {
      timer = undefined;
      const scopes = [...pending];
      pending.clear();
      notify(scopes);
    }, 75);
  }

  function attach(folder: "" | "canvas" | "assets" | typeof PROJECT_DATA_DIRECTORY) {
    watches.get(folder)?.close();
    watches.delete(folder);
    try {
      const directory = path.join(workspace, folder);
      if (!lstatSync(directory).isDirectory()) return;
      const watcher = watch(directory, { recursive: !!folder, persistent: false }, (event, filename) => {
        if (!filename) {
          if (!folder) { attach("canvas"); attach("assets"); attach(PROJECT_DATA_DIRECTORY); }
          changed(...all);
          return;
        }
        const name = filename.replaceAll("\\", "/");
        if (!folder) {
          if (name === "canvas" || name === "assets") {
            if (event === "rename") attach(name);
            if (name === "canvas") changed(...all);
            else changed("workspace");
          } else if (name === PROJECT_DATA_DIRECTORY && event === "rename") {
            // What the folder holds when it appears, such as the asset records and history, was never heard of.
            attach(PROJECT_DATA_DIRECTORY);
            changed("workspace", "jobs");
          }
        } else if (folder === "assets") changed("workspace");
        // Of OhMyGame's folder, only its media, their records and the generation history are the canvas's to hear about.
        else if (folder === PROJECT_DATA_DIRECTORY) {
          if (name === "jobs" || name.startsWith("jobs/")) changed("jobs");
          else if (name === "assets.json" || isProjectMediaPath(`${PROJECT_DATA_DIRECTORY}/${name}/`)) changed("workspace");
        }
        else if (/^(boards|editor)(\/[^/]+\.json)?$/.test(name)) changed("board");
        else if (/^(documents|tables)(\/[^/]+\.(md|json))?$/.test(name) || name === "index.json") changed("workspace");
      });
      watches.set(folder, watcher);
      watcher.on("error", () => {
        watcher.close();
        changed(...all);
      });
    } catch { /* Missing directories can appear later. The client also reconciles periodically. */ }
  }
  attach("");
  attach("canvas");
  attach("assets");
  attach(PROJECT_DATA_DIRECTORY);
  return () => {
    clearTimeout(timer);
    for (const watcher of watches.values()) watcher.close();
  };
}
