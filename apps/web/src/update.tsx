import type { UpdateActivityStatus, UpdateCheckStatus, UpdateFailureStatus } from "@omg/protocol";
import { useEffect, useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { inShell, macWindow, shellInvoke } from "./appearance.ts";
import { canManageHost, engine, onEvents, onResync, setEngineUpdateHold, useCanManageHost } from "./engine.ts";
import { t } from "./i18n.ts";
import { ArrowDownToLine, DangerCircle, RefreshCw, Spinner } from "./icons.ts";
import { resolveUpdateState, type Update } from "./update-state.ts";

/**
 * A newer omg, as this computer's engine sees it: found by its periodic check, downloaded beside the install, then put in
 * place with the engine starting again. Only a page on this computer offers it: the update changes this computer.
 */

let update: Update = { state: "none" };
let updateCheck: UpdateCheckStatus | undefined;
let running = "";
/** The engine's version when the page first asked: a different one means it was updated, so the page loads again. */
let known = "";
let watching = false;
let relaunching = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of Array.from(listeners)) listener();
}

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
  // Only hold the disconnected banner during actual package replacement & restart, never while waiting on active chats.
  setEngineUpdateHold(next.state === "installing");
  notify();
}

async function read(force = false): Promise<string | undefined> {
  const status = (await engine.run("status", {}).catch(() => undefined))?.data as
    | {
        engineVersion?: string;
        updateAvailable?: string;
        updateDownloaded?: string;
        updateCheck?: UpdateCheckStatus;
        updateActivity?: UpdateActivityStatus;
        updateFailure?: UpdateFailureStatus;
      }
    | undefined;
  if (!status?.engineVersion) return undefined;
  updateCheck = status.updateCheck;
  known ||= status.engineVersion;
  if (status.engineVersion !== known) {
    reloadUpdatedApp();
    return status.engineVersion;
  }
  if (running) {
    // Adopt structured server phases (downloading %, verifying, waiting, installing) while keeping our optimistic placeholder until activity starts.
    if (status.updateActivity) set(resolveUpdateState(status));
    else notify();
    return status.engineVersion;
  }
  // A user-triggered failure stays until tried again or re-checked from Settings › About.
  if (!force && update.state === "error" && !update.background) {
    notify();
    return status.engineVersion;
  }
  set(resolveUpdateState(status));
  return status.engineVersion;
}

function watch(): void {
  if (watching || !canManageHost()) return;
  watching = true;
  void read();
  // An update run from here, the command line, or background auto-update reports structured phases via `update.changed`.
  onEvents((event) => {
    if (event.type === "update.changed") return void read();
    const data = event.data as { entry?: string };
    if (data.entry === "update" && event.type === "job.finished" && !running) void read();
  });
  onResync(() => void read());
}

/** Runs `update`: `download` only fetches it; without, it goes in place and the page loads again on the new engine. */
async function run(download: boolean, targetVersion?: string): Promise<void> {
  if (running) return;
  const pinned = targetVersion ?? ("version" in update ? update.version : undefined);
  running = download ? "download" : "install";
  set(download ? { state: "downloading", ...(pinned ? { version: pinned } : {}) } : { state: "installing", ...(pinned ? { version: pinned } : {}) });
  const failed = (message: string, reason?: string) => {
    running = "";
    set({ state: "error", message, download, ...(reason ? { reason } : {}), ...(pinned ? { version: pinned } : {}) });
  };
  let result: { data?: unknown };
  try {
    result = await engine.run("update", {
      ...(download ? { download: true } : {}),
      ...(pinned ? { expectedVersion: pinned } : {}),
    });
  } catch (cause) {
    const body = (cause as { body?: { reason?: string; message?: string } })?.body;
    const reason = body?.reason;
    if (reason === "version_changed") {
      running = "";
      await read(true);
      return;
    }
    const localized =
      reason === "update_translocated"
        ? t("update.macTranslocated")
        : reason === "update_read_only"
          ? t("update.macReadOnly")
          : undefined;
    failed(localized ?? (cause instanceof Error ? cause.message : String(cause)), reason);
    return;
  }
  const updated = (result.data as { updated?: boolean } | undefined)?.updated;
  if (download || updated === false) {
    running = "";
    await read(true);
    return;
  }
  // The engine stops and starts again with the new omg; `read` loads the page again once it answers with it.
  // If the new engine had to pick another port on desktop, ask the shell to reconnect once the swap window has passed.
  let missing = 0;
  let nudgedShell = false;
  for (let tries = 0; tries < 120; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const current = await read();
    if (relaunching || (current && current !== known)) return;
    if (!current) {
      missing++;
      if (!nudgedShell && missing >= 12 && inShell()) {
        nudgedShell = true;
        void shellInvoke("ensure_engine").catch(() => {});
      }
    } else {
      missing = 0;
    }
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
export const retryUpdate = () => void run(update.state === "error" && update.download, update.state === "error" ? update.version : undefined);

export function useUpdate(): Update {
  const host = useCanManageHost();
  useEffect(() => {
    if (host) watch();
  }, [host]);
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => update,
  );
}

export function useUpdateCheck(): UpdateCheckStatus | undefined {
  const host = useCanManageHost();
  useEffect(() => {
    if (host) watch();
  }, [host]);
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => updateCheck,
  );
}

/** The sidebar's accent dot beside the account: icon-only at rest, opening to its short label on hover. */
export function UpdatePill() {
  const update = useUpdate();
  if (update.state === "none") return null;
  // Keep silent background auto-downloads and background failures out of the sidebar; Settings › About shows details.
  if ((update.state === "downloading" || update.state === "verifying" || update.state === "error") && update.background) return null;
  if (update.state === "downloading") {
    if (update.percent === undefined) {
      return (
        <span className="sidebar-update is-busy" role="status" aria-label={t("update.downloading")} title={t("update.downloading")}>
          <Spinner size="sm" />
          <span>{t("update.downloadingShort")}</span>
        </span>
      );
    }
    return (
      <div className="sidebar-update-progress" role="progressbar" aria-label={t("update.downloading")} title={t("update.downloading")} aria-valuenow={update.percent} aria-valuemin={0} aria-valuemax={100}>
        <span className="sidebar-update-fill" style={{ transform: `scaleX(${Math.min(1, Math.max(0, update.percent / 100))})` }} />
        <span className="sidebar-update-percent">{update.percent}%</span>
      </div>
    );
  }
  if (update.state === "verifying") {
    return (
      <span className="sidebar-update is-busy" role="status" aria-label={t("update.verifying")} title={t("update.verifying")}>
        <Spinner size="sm" />
        <span>{t("update.verifyingShort")}</span>
      </span>
    );
  }
  if (update.state === "waiting") {
    const label = t("update.waitingTasks", { count: update.count });
    return (
      <span className="sidebar-update is-busy" role="status" aria-label={label} title={label}>
        <Spinner size="sm" />
        <span>{t("update.waitingShort")}</span>
      </span>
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
