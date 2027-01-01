// A path relative to another as the engine shows and keeps it: with `/` on every system, as Git and the web do.
import { existsSync } from "node:fs";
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

/** The person's folder: HOME first (except POSIX-style Git Bash HOME like `/c/...` on Windows when USERPROFILE is set), else `os.homedir()`. */
export const userHome = (platform: NodeJS.Platform = process.platform): string => {
  const home = process.env.HOME;
  if (platform === "win32") {
    if (home && !home.startsWith("/")) return home;
    return process.env.USERPROFILE || home || os.homedir();
  }
  return home || os.homedir();
};

/** A path as typed into a shell: in double quotes when it has a space or a character a shell reads (PowerShell too). */
export function shellPath(value: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\p{L}\p{N}_@%+=:,./\\~-]+$/u.test(value)) return value;
  return `"${platform === "win32" ? value : value.replace(/["$`\\]/g, "\\$&")}"`;
}

/**
 * Why `name` can't be a file or folder's name in a project, or undefined when it can. Projects go to other computers
 * (ZIPs, Git, sharing), so names Windows refuses are refused everywhere: its device names (CON, AUX, COM1…, also
 * with an extension), a dot or space at the end, and `<>:"|?*`. Node would write them on Windows too, through `\\?\`
 * paths, leaving entries Explorer, PowerShell and Git can't reach.
 */
export function nameProblem(name: string): string | undefined {
  if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) return "give one without slashes";
  if (/[<>:"|?*]/.test(name) || [...name].some((char) => char < " ")) return 'give one without < > : " | ? * or control characters';
  if (/[. ]$/.test(name)) return "give one that doesn't end in a dot or a space";
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\.|$)/i.test(name)) return `Windows keeps ${name.split(".")[0]} for a device`;
  return undefined;
}

/** Trims a user-supplied filesystem path and strips matching surrounding quotes (e.g. Windows Explorer "Copy as path") without redirecting existing POSIX paths. */
export function cleanUserPath(raw: string, baseCwd?: string, platform: NodeJS.Platform = process.platform): string {
  if (!raw) return raw;
  const existsAsGiven = (candidate: string): boolean => {
    if (platform === "win32") return false;
    const resolved = baseCwd && !path.isAbsolute(candidate) ? path.resolve(baseCwd, candidate) : candidate;
    return existsSync(resolved);
  };
  if (existsAsGiven(raw)) return raw;
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    if (!existsAsGiven(trimmed)) {
      const inner = trimmed.slice(1, -1);
      return existsAsGiven(inner) ? inner : inner.trim();
    }
  }
  return trimmed;
}

/** `~` at the start of a typed folder, as the person's folder (also `~\` on Windows). */
export const expandTilde = (value: string): string => value.replace(process.platform === "win32" ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/, userHome());

const OS_METADATA = new Set([".DS_Store", "Thumbs.db", "__MACOSX"]);

/** OS-generated clutter (Finder metadata, AppleDouble `._*` sidecars, Windows thumbnail cache) excluded from archives and folder hashes. */
export const isOsMetadata = (name: string): boolean => OS_METADATA.has(name) || name.startsWith("._");
