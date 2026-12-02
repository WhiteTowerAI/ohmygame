import { spawn } from "node:child_process";
import { lstat, rename, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { downloadRelease, PermanentPluginDownloadError } from "../src/daemon/plugin-releases.js";

// Shared by the scripts that prepare pinned third-party content under .runtime/.

/** Swaps a freshly prepared directory into place, restoring the old one on failure. */
export async function replaceDirectory(source: string, destination: string): Promise<void> {
  const backup = `${destination}.previous`;
  await rm(backup, { recursive: true, force: true });
  let hasBackup = false;
  try {
    await rename(destination, backup);
    hasBackup = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(source, destination);
  } catch (error) {
    if (hasBackup) await rename(backup, destination);
    throw error;
  }
  if (hasBackup) await rm(backup, { recursive: true, force: true });
}

export function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `git exited with ${code}`)));
  });
}

const DOWNLOAD_ATTEMPTS = 4;

/** Each CI job downloads the same archives, and the host refuses some of them under load. */
export async function downloadWithRetry(
  url: string,
  file: string,
  maxBytes: number,
  signal?: AbortSignal,
  { download = downloadRelease, pause = sleep as (ms: number) => Promise<unknown> } = {},
): Promise<void> {
  // Callers own a fresh staging directory. Reject an existing entry before a
  // refusal or redirect can fail without opening the destination.
  const prior = await lstat(file).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (prior) throw Object.assign(new Error("The download destination already exists"), { code: "EEXIST" });
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await download(url, file, maxBytes, signal);
    } catch (cause) {
      // A failed exclusive open did not create this file.
      if ((cause as NodeJS.ErrnoException)?.code === "EEXIST") throw cause;
      // The download refuses to overwrite, so a partial file would fail the next attempt.
      await rm(file, { force: true });
      if (cause instanceof PermanentPluginDownloadError || attempt === DOWNLOAD_ATTEMPTS || signal?.aborted) throw cause;
      console.warn(`Plugin download attempt ${attempt} of ${DOWNLOAD_ATTEMPTS} failed; trying again`);
      await pause(1_000 * 2 ** attempt);
    }
  }
}
