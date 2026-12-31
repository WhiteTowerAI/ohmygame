import { accessSync, constants, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ErrorBody, ErrorCode, InputIssue } from "@omg/protocol";
import { fetchErrorReason, isTimeoutError, proxyInUse, ResponseTooLargeError, shownProxy } from "./network.ts";
import { relativePath } from "./relative.ts";

/** An error an entry or the engine reports to the caller as it is. */
export class EngineError extends Error {
  readonly code: ErrorCode;
  readonly reason?: string;
  readonly next?: string;
  readonly retryable: boolean;
  readonly issues?: InputIssue[];
  provider?: ErrorBody["provider"];

  constructor(code: ErrorCode, message: string, options: { reason?: string; next?: string; retryable?: boolean; issues?: InputIssue[] } = {}) {
    super(message);
    this.code = code;
    this.reason = options.reason;
    this.next = options.next;
    this.retryable = options.retryable ?? (code === "unavailable");
    this.issues = options.issues;
  }

  toBody(): ErrorBody {
    return {
      code: this.code,
      message: this.message,
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.next ? { next: this.next } : {}),
      retryable: this.retryable,
      ...(this.provider ? { provider: this.provider } : {}),
      ...(this.issues ? { issues: this.issues } : {}),
    };
  }
}

export interface DownloadErrorOptions {
  /** Subject phrase after "Downloading" / "Couldn't download", e.g. `"the 3D model"` or `"from OpenRouter"`. */
  target: string;
  callerSignal?: AbortSignal;
  timeoutSignal?: AbortSignal;
  /** Optional guidance appended to timeout and transport errors (e.g. resume hint). */
  resumeHint?: string;
  /** Overrides `ResponseTooLargeError.message` when the caller formats size-limit errors differently. */
  tooLargeMessage?: string;
}

/** Classifies download/stream errors into a consistent `EngineError`, giving caller cancellation priority over timeouts. */
export function classifyDownloadError(cause: unknown, options: DownloadErrorOptions): EngineError {
  if (cause instanceof ResponseTooLargeError) {
    return new EngineError("failed", options.tooLargeMessage ?? cause.message, { retryable: false });
  }
  const suffix = options.resumeHint ? ` ${options.resumeHint}` : "";
  const timedOut = () =>
    new EngineError("unavailable", `Downloading ${options.target} timed out.${suffix}`, { retryable: true });
  const isRemappable =
    !(cause instanceof EngineError) ||
    cause.code === "cancelled" ||
    (cause.code === "unavailable" && cause.retryable && !cause.next && !cause.provider && !cause.reason);
  if (options.callerSignal?.aborted && isRemappable) {
    return isTimeoutError(options.callerSignal.reason) ? timedOut() : new EngineError("cancelled", "Cancelled.");
  }
  if (options.timeoutSignal?.aborted && isRemappable) {
    return timedOut();
  }
  if (cause instanceof EngineError) return cause;
  if (isTimeoutError(cause)) return timedOut();
  return new EngineError("unavailable", `Couldn't download ${options.target} (${fetchErrorReason(cause)}).${suffix}`, {
    retryable: true,
  });
}

/** Anything thrown, as the body a caller sees. Unexpected errors keep their message, never a stack. */
export function errorBody(cause: unknown): ErrorBody {
  if (cause instanceof EngineError) {
    const body = cause.toBody();
    // Nothing reached through a proxy: likely the proxy, which the person set and can change.
    const proxy = proxyInUse();
    if (proxy && cause.code === "unavailable" && /can't be reached|Couldn't reach/.test(body.message))
      return { ...body, message: `${body.message.replace(/([^.!?])$/, "$1.")} Requests go through the proxy ${shownProxy(proxy)}; check it in Settings › Network.` };
    return body;
  }
  const message = fileProblem(cause) ?? (cause instanceof Error ? cause.message : String(cause));
  return { code: "failed", message, retryable: false };
}

const READS = new Set(["read", "scandir", "opendir", "stat", "lstat", "access", "readlink"]);

/**
 * A file the engine couldn't write (or read) for want of permission or space, or because another program has it open,
 * said in words: the path as the project knows it, never the temporary file written beside it. Undefined for any
 * other error.
 */
export function fileProblem(cause: unknown): string | undefined {
  const error = cause as (NodeJS.ErrnoException & { dest?: string }) | undefined;
  if (!(error instanceof Error) || typeof error.path !== "string") return undefined;
  const file = error.path.replace(/(?:\.\d+\.[0-9a-f]{8}|\.\d+\.\d{13,}|\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\.[0-9a-f]{8}|\.\d+)?\.tmp$/i, "");
  // Windows won't move, replace or delete a file another program opened without sharing it: EBUSY, or EPERM when
  // replacing one that isn't read-only.
  if (error.code === "EBUSY" || (process.platform === "win32" && error.code === "EPERM" && error.syscall === "rename" && writable(error.dest)))
    return `${shown(error.code === "EPERM" ? error.dest! : file)} is open in another program. Close it there, then try again.`;
  const why =
    error.code === "EACCES" || error.code === "EPERM" ? "there's no permission. Check that the folder isn't read-only, then try again." :
    error.code === "EROFS" ? "the disk is read-only." :
    error.code === "ENOSPC" ? "the disk is full. Free some space, then try again." :
    undefined;
  if (!why) return undefined;
  return `Can't ${READS.has(error.syscall ?? "") ? "read" : "write"} ${shown(file)}: ${why}`;
}

const writable = (file: string | undefined) => {
  try {
    return file !== undefined && existsSync(file) && (accessSync(file, constants.W_OK), true);
  } catch {
    return false;
  }
};

/** A path inside a project relative to it; anything else from the home folder (~) on. */
function shown(file: string): string {
  for (let folder = path.dirname(file); folder !== path.dirname(folder); folder = path.dirname(folder))
    if (existsSync(path.join(folder, "ohmygame.json"))) return relativePath(folder, file);
  const home = os.homedir();
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
}
