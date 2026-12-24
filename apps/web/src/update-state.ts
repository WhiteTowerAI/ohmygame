import { compareVersion, type UpdateActivityStatus, type UpdateFailureStatus } from "@omg/protocol";

export type Update =
  | { state: "none" }
  | { state: "available"; version: string }
  | { state: "downloading"; percent?: number; version?: string; background?: boolean }
  | { state: "verifying"; version?: string; background?: boolean }
  | { state: "ready"; version: string }
  | { state: "waiting"; count: number; version?: string }
  | { state: "installing"; message?: string; version?: string }
  | { state: "error"; message: string; download: boolean; reason?: string; version?: string; background?: boolean };

/** Resolves the UI's update state from engine `status`: active phases surface first, and a newer available release is never masked by an older staged download. */
export function resolveUpdateState(status: {
  updateAvailable?: string;
  updateDownloaded?: string;
  updateActivity?: UpdateActivityStatus;
  updateFailure?: UpdateFailureStatus;
}): Update {
  const activity = status.updateActivity;
  if (activity) {
    const bg = activity.background ? { background: true as const } : {};
    if (activity.phase === "downloading") {
      return {
        state: "downloading",
        ...(activity.fraction !== undefined ? { percent: Math.round(activity.fraction * 100) } : {}),
        version: activity.targetVersion,
        ...bg,
      };
    }
    if (activity.phase === "verifying") return { state: "verifying", version: activity.targetVersion, ...bg };
    if (activity.phase === "waiting") return { state: "waiting", count: activity.waitingFor ?? 1, version: activity.targetVersion };
    return { state: "installing", version: activity.targetVersion };
  }
  const failure = status.updateFailure;
  const hasNewerAvailable = Boolean(status.updateAvailable && (!status.updateDownloaded || compareVersion(status.updateAvailable, status.updateDownloaded) > 0));
  if (failure && failure.phase === "install" && (!failure.version || failure.version === status.updateDownloaded || failure.version === status.updateAvailable)) {
    return {
      state: "error",
      message: failure.message,
      download: !status.updateDownloaded || hasNewerAvailable,
      reason: failure.reason,
      ...(failure.version ? { version: failure.version } : {}),
      background: true,
    };
  }
  if (hasNewerAvailable && status.updateAvailable) {
    if (failure && failure.phase === "download" && (!failure.version || failure.version === status.updateAvailable)) {
      return {
        state: "error",
        message: failure.message,
        download: true,
        reason: failure.reason,
        version: status.updateAvailable,
        background: true,
      };
    }
    return { state: "available", version: status.updateAvailable };
  }
  if (status.updateDownloaded) return { state: "ready", version: status.updateDownloaded };
  return { state: "none" };
}
