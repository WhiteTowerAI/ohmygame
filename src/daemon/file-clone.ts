import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Clones a file: the copy shares the original's blocks on disk until either
 * of them is changed, so it takes no room and hardly any time. Resolves to
 * false where the file system cannot clone it, such as across volumes or on
 * one that keeps no shared blocks, and the caller copies the file instead.
 * `target` must not exist. Timestamps come from the source.
 *
 * macOS (APFS) and Windows (ReFS, Dev Drive) clone through the native module
 * in `native/file-clone`; Linux (Btrfs, XFS) through Node itself. Without the
 * native module, as in a build that could not compile it, nothing clones
 * there and files are copied.
 */
export type CloneFile = (source: string, target: string) => Promise<boolean>;

// The same two folders up from `src/daemon` and `dist/daemon`, inside or outside the app's archive.
const NATIVE_MODULE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "native",
  "file-clone",
  "build",
  "Release",
  "file_clone.node",
);
// What Node says when the file system cannot clone, as opposed to failing.
const CANNOT_CLONE = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL", "ENOTTY", "EBADF"]);

let native: { clone: CloneFile } | null | undefined;

function nativeModule(): { clone: CloneFile } | null {
  if (native === undefined) {
    try {
      native = createRequire(import.meta.url)(NATIVE_MODULE) as { clone: CloneFile };
    } catch {
      native = null;
    }
  }
  return native;
}

export const cloneFile: CloneFile = async (source, target) => {
  if (process.platform === "linux") {
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
      return true;
    } catch (error) {
      if (CANNOT_CLONE.has((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  }
  const module = nativeModule();
  if (!module) return false;
  if (process.platform === "win32")
    return await module.clone(path.toNamespacedPath(source), path.toNamespacedPath(target));
  return await module.clone(source, target);
};

/** Whether this build can clone files at all on this system. */
export function canClone(): boolean {
  return process.platform === "linux" || nativeModule() !== null;
}
