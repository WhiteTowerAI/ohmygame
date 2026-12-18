import { useEffect, useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { inShell, macWindow, shellInvoke } from "./appearance.ts";
import { engine, isLocal, onEvents, onResync, setEngineUpdateHold } from "./engine.ts";
import { t } from "./i18n.ts";
import { ArrowDownToLine, DangerCircle, RefreshCw, Spinner } from "./icons.ts";
import { resolveUpdateState, type Update } from "./update-state.ts";

/**
 * A newer omg, as this computer's engine sees it: found by its periodic check, downloaded beside the install, then put in
 * place with the engine starting again. Only a page on this computer offers it: the update changes this computer.
 */

let update: Update = { state: "none" };
let running = "";
/** The engine's version when the page first asked: a different one means it was updated, so the page loads again. */
let known = "";
let watching = false;
let relaunching = false;
const listeners = new Set<() => void>();

function reloadUpdatedApp(): void {
  if (relaunching) return;
  relaunching = true;
  if (macWindow() && inShell()) {
    void shellInvoke("relaunch_desktop").catch(() => location.reload());
    return;
  }
  location.reload();
}

function set(next: Update): void {
  update = next;
  setEngineUpdateHold(next.state === "installing");
  for (const listener of Array.from(listeners)) listener();
}

async function read(force = false): Promise<string | undefined> {
  const status = (await engine.run("status", {}).catch(() => undefined))?.data as
    | { engineVersion?: string; updateAvailable?: string; updateDownloaded?: string }
    | undefined;
  if (!status?.engineVersion) return undefined;
  known ||= status.engineVersion;
  if (status.engineVersion !== known) reloadUpdatedApp();
  // A failure stays until tried again or re-checked from Settings › About.
  else if (running || (!force && update.state === "error")) return status.engineVersion;
  else set(resolveUpdateState(status));
  return status.engineVersion;
}

function watch(): void {
  if (watching || !isLocal()) return;
  watching = true;
  void read();
  // An update run from here or from the command line: its download shows its share done, the rest what it does now.
  onEvents((event) => {
    // The periodic check found one, or one was downloaded or put in place.
    if (event.type === "update.changed") return void read();
    const data = event.data as { entry?: string; progress?: { message: string; fraction?: number } };
    if (data.entry !== "update") return;
    if (event.type === "job.progress" && data.progress) {
      set(data.progress.fraction === undefined ? { state: "installing", message: data.progress.message } : { state: "downloading", percent: Math.round(data.progress.fraction * 100) });
    } else if (event.type === "job.finished" && !running) void read();
  });
  onResync(() => void read());
}

/** Runs `update`: `download` only fetches it; without, it goes in place and the page loads again on the new engine. */
async function run(download: boolean): Promise<void> {
  if (running) return;
  running = download ? "download" : "install";
  set(download ? { state: "downloading", percent: 0 } : { state: "installing" });
  const failed = (message: string, reason?: string) => {
    running = "";
    set({ state: "error", message, download, ...(reason ? { reason } : {}) });
  };
  try {
    await engine.run("update", download ? { download: true } : {});
  } catch (cause) {
    const body = (cause as { body?: { reason?: string; message?: string } })?.body;
    const reason = body?.reason;
    const localized = reason === "update_translocated" ? t("update.macTranslocated") : reason === "update_read_only" ? t("update.macReadOnly") : undefined;
    failed(localized ?? (cause instanceof Error ? cause.message : String(cause)), reason);
    return;
  }
  if (download) {
    running = "";
    await read();
    return;
  }
  // The engine stops and starts again with the new omg; `read` loads the page again once it answers with it.
  for (let tries = 0; tries < 120; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await read();
  }
  failed(t("update.noRestart"));
}

/** Asks now instead of waiting for the next periodic check; the state then says what it found. */
export async function checkUpdate(): Promise<void> {
  await engine.run("update", { check: true });
  await read(true);
}

export const downloadUpdate = () => void run(true);
export const installUpdate = () => void run(false);
/** Tries a failed step again: the download, or putting it in place. */
export const retryUpdate = () => void run(update.state === "error" && update.download);

export function useUpdate(): Update {
  useEffect(watch, []);
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => update,
  );
}

/** The sidebar's accent dot beside the account: it opens to its name on hover, and fills while it downloads. */
export function UpdatePill() {
  const update = useUpdate();
  if (update.state === "none") return null;
  if (update.state === "downloading") {
    return (
      <div className="sidebar-update-progress" role="progressbar" aria-label={t("update.downloading")} title={t("update.downloading")} aria-valuenow={update.percent} aria-valuemin={0} aria-valuemax={100}>
        <span className="sidebar-update-fill" style={{ transform: `scaleX(${Math.min(1, Math.max(0, update.percent / 100))})` }} />
        <span className="sidebar-update-percent">{update.percent}%</span>
      </div>
    );
  }
  if (update.state === "installing") {
    // Nothing to click: the engine is putting it in place and starting again.
    const installingTip = macWindow() && inShell() ? t("update.installingMac") : (update.message ?? t("update.installing"));
    return (
      <span className="sidebar-update is-busy" role="status" aria-label={installingTip} title={installingTip}>
        <Spinner size="sm" />
        <span>{t("update.installing")}</span>
      </span>
    );
  }
  const action =
    update.state === "available"
      ? { icon: <ArrowDownToLine size="sm" />, name: t("update.update"), label: t("update.updateTo", { version: update.version }), run: downloadUpdate }
      : update.state === "ready"
        ? { icon: <RefreshCw size="sm" />, name: t("update.restart"), label: t("update.restartToUpdate", { version: update.version }), run: installUpdate }
        : { icon: <DangerCircle size="sm" />, name: t("update.issue"), label: t("update.failed"), run: () => navigate("/settings/about") };
  return (
    <button type="button" className={`sidebar-update${update.state === "error" ? " is-warning" : ""}`} aria-label={action.label} title={action.label} onClick={action.run}>
      {action.icon}
      <span>{action.name}</span>
    </button>
  );
}
