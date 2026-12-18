import { compareVersion } from "@omg/protocol";

export type Update =
  | { state: "none" }
  | { state: "available"; version: string }
  | { state: "downloading"; percent: number }
  | { state: "ready"; version: string }
  | { state: "installing"; message?: string }
  | { state: "error"; message: string; download: boolean; reason?: string };

/** Resolves the UI's update state from engine `status`: a newer available release is never masked by an older staged download. */
export function resolveUpdateState(status: { updateAvailable?: string; updateDownloaded?: string }): Update {
  if (status.updateAvailable && (!status.updateDownloaded || compareVersion(status.updateAvailable, status.updateDownloaded) > 0)) {
    return { state: "available", version: status.updateAvailable };
  }
  if (status.updateDownloaded) return { state: "ready", version: status.updateDownloaded };
  return { state: "none" };
}
