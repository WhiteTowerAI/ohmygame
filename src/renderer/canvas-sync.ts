import type { CanvasOpsEvent, CanvasSyncScope } from "../shared/canvas-workspace.js";
import { streamSnapshots } from "./api.js";
import { isDesktopClosing } from "./desktop-save.js";

type Listener = (scopes: CanvasSyncScope[]) => void;
type OpsListener = (event: CanvasOpsEvent) => void;
const projects = new Map<string, { controller: AbortController; listeners: Set<Listener>; ops: Set<OpsListener> }>();

/** The project's canvas events, shared by everything that follows them; it closes when the last one stops. */
function follow(projectId: string, add: (project: { listeners: Set<Listener>; ops: Set<OpsListener> }) => () => void): () => void {
  let project = projects.get(projectId);
  if (!project) {
    const created = { controller: new AbortController(), listeners: new Set<Listener>(), ops: new Set<OpsListener>() };
    project = created;
    projects.set(projectId, created);
    void streamSnapshots<CanvasSyncScope[] | CanvasOpsEvent>(`/projects/${encodeURIComponent(projectId)}/canvas/events`, created.controller.signal, (event) => {
      if (Array.isArray(event)) for (const notify of created.listeners) notify(event);
      else for (const notify of created.ops) notify(event);
    });
  }
  const remove = add(project), current = project;
  return () => {
    remove();
    if (!current.listeners.size && !current.ops.size) {
      current.controller.abort();
      projects.delete(projectId);
    }
  };
}

/** Hears the operations applied to the project's boards, by anyone, as the daemon applies them. */
export function followCanvasOps(projectId: string, listener: OpsListener): () => void {
  return follow(projectId, ({ ops }) => { ops.add(listener); return () => ops.delete(listener); });
}

export function followCanvasChanges(projectId: string, scope: CanvasSyncScope, refresh: () => Promise<void>) {
  let active = true;
  let running = false;
  let dirty = false;
  // Loading a workspace also restores its drafts, including in a background window.
  let needsInitialLoad = scope === "workspace";
  const reconcile = async () => {
    dirty = true;
    if (running) return;
    running = true;
    try {
      while (active && dirty && (needsInitialLoad || !document.hidden) && !isDesktopClosing()) {
        needsInitialLoad = false;
        dirty = false;
        await refresh().catch(() => {});
      }
    } finally { running = false; }
  };
  const listener: Listener = (scopes) => { if (scopes.includes(scope)) void reconcile(); };
  const stop = follow(projectId, ({ listeners }) => { listeners.add(listener); return () => listeners.delete(listener); });
  void reconcile();
  const timer = window.setInterval(reconcile, 60_000);
  document.addEventListener("visibilitychange", reconcile);
  return () => {
    active = false;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", reconcile);
    stop();
  };
}
