import { compareVersion, type UpdateActivityStatus } from "@omg/protocol";

export type Update =
  | { state: "none" }
  | { state: "available"; version: string }
  | { state: "downloading"; percent?: number; version?: string }
  | { state: "verifying"; version?: string }
  | { state: "ready"; version: string }
  | { state: "waiting"; count: number; version?: string }
  | { state: "installing"; message?: string; version?: string }
  | { state: "error"; message: string; download: boolean; reason?: string; version?: string };

/** Resolves the UI's update state from engine `status`: active phases surface first, and a newer available release is never masked by an older staged download. */
export function resolveUpdateState(status: {
  updateAvailable?: string;
  updateDownloaded?: string;
  updateActivity?: UpdateActivityStatus;
}): Update {
  const activity = status.updateActivity;
  if (activity) {
    if (activity.phase === "downloading") {
      return {
        state: "downloading",
        ...(activity.fraction !== undefined ? { percent: Math.round(activity.fraction * 100) } : {}),
        version: activity.targetVersion,
      };
    }
    if (activity.phase === "verifying") return { state: "verifying", version: activity.targetVersion };
    if (activity.phase === "waiting") return { state: "waiting", count: activity.waitingFor ?? 1, version: activity.targetVersion };
    return { state: "installing", version: activity.targetVersion };
  }
  if (status.updateAvailable && (!status.updateDownloaded || compareVersion(status.updateAvailable, status.updateDownloaded) > 0)) {
    return { state: "available", version: status.updateAvailable };
  }
  if (status.updateDownloaded) return { state: "ready", version: status.updateDownloaded };
  return { state: "none" };
}
