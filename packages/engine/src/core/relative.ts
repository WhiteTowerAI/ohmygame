// A path relative to another as the engine shows and keeps it: with `/` on every system, as Git and the web do.
import os from "node:os";
import path from "node:path";

export const relativePath = (from: string, to: string): string => path.relative(from, to).split(path.sep).join("/");

/** `to` relative to `from` when it is inside it, else whole: a path the person chose, which may be anywhere. */
export function shownPath(from: string, to: string): string {
  const relative = path.relative(from, to);
  return relative.startsWith("..") || path.isAbsolute(relative) ? to : relative.split(path.sep).join("/") || ".";
}

function canonicalPath(target: string, platform: NodeJS.Platform): string {
  const ops = platform === "win32" ? path.win32 : path.posix;
  const resolved = ops.resolve(target);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Whether `a` and `b` refer to the same path, normalizing separators and comparing case-insensitively on Windows. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!a || !b) return false;
  return canonicalPath(a, platform) === canonicalPath(b, platform);
}

/** Whether `candidate` is equal to or inside `root`, normalizing separators and comparing case-insensitively on Windows. */
export function isWithinPath(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!root || !candidate) return false;
  const sep = platform === "win32" ? "\\" : "/";
  const base = canonicalPath(root, platform);
  const target = canonicalPath(candidate, platform);
  if (target === base) return true;
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return target.startsWith(prefix);
}

/** Whether `candidate` is inside `root`, not `root` itself. */
export const isInsidePath = (root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean =>
  isWithinPath(root, candidate, platform) && !samePath(root, candidate, platform);

/** The person's folder: HOME first off Windows, as Bun's `os.homedir()` keeps the HOME it started with (a test's would
 * be ignored); on Windows `os.homedir()`, which is USERPROFILE (Git Bash's HOME is its own). */
export const userHome = (): string => (process.platform === "win32" ? os.homedir() : process.env.HOME || os.homedir());

/** `~` at the start of a typed folder, as the person's folder (also `~\` on Windows). */
export const expandTilde = (value: string): string => value.replace(process.platform === "win32" ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/, userHome());
