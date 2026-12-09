// What `fs.watch` reports isn't only edits: on Windows (NTFS) reading a file can update its last-access time, which
// arrives as a change too. An edit, a new file or one renamed in moves its modified or change time; a read moves neither.
import { statSync } from "node:fs";
import path from "node:path";

/**
 * For one watcher on `root`: whether the file `name` (as the watcher names it) was edited, added or removed since it
 * last said so, or since the watching began. Folders never are: their files say it.
 */
export function editedSince(root: string): (name: string) => boolean {
  const seen = new Map<string, number>();
  // A file's times come from a coarser clock than Date.now() (NTFS's ticks every 15.6 ms): an edit as the watching
  // begins may be stamped a little before it.
  const started = Date.now() - 100;
  return (name) => {
    let stat;
    try {
      stat = statSync(path.join(root, name));
    } catch {
      seen.delete(name);
      return true;
    }
    if (stat.isDirectory()) return false;
    const changed = Math.max(stat.mtimeMs, stat.ctimeMs);
    if (changed <= (seen.get(name) ?? started)) return false;
    seen.set(name, changed);
    return true;
  };
}
