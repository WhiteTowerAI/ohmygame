// A path relative to another as the engine shows and keeps it: with `/` on every system, as Git and the web do.
import path from "node:path";

export const relativePath = (from: string, to: string): string => path.relative(from, to).split(path.sep).join("/");

/** `to` relative to `from` when it is inside it, else whole: a path the person chose, which may be anywhere. */
export function shownPath(from: string, to: string): string {
  const relative = path.relative(from, to);
  return relative.startsWith("..") || path.isAbsolute(relative) ? to : relative.split(path.sep).join("/") || ".";
}
