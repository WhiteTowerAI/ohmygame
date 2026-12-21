// What `fs.watch` reports isn't only edits: on Windows (NTFS) reading a file can update its last-access time, which
// arrives as a change too. An edit, a new file or one renamed in moves its modified or change time; a read moves neither.
import { statSync, type WatchEventType } from "node:fs";
import path from "node:path";

const MAX_SEEN = 10_000;

/**
 * A watcher can ignore directory notifications or Windows access-only notifications. A rename is meaningful even
 * if the file has the same timestamps, for example when the user moves an existing file into the project.
 */
export function editedSince(root: string, { filesOnly = false, filterAccess = process.platform === "win32" } = {}): (event: WatchEventType, name: string) => boolean {
  const seen = new Map<string, string>();
  // A file's times come from a coarser clock than Date.now() (NTFS's ticks every 15.6 ms): an edit as the watching
  // begins may be stamped a little before it.
  const started = Date.now() - 100;
  return (event, name) => {
    if (!filesOnly && !filterAccess) return true;
    let info;
    try {
      info = statSync(path.join(root, name));
    } catch {
      seen.delete(name);
      return true;
    }
    if (info.isDirectory()) return !filesOnly && (!filterAccess || event === "rename");
    if (!filterAccess || !info.isFile()) return true;
    const before = seen.get(name);
    const signature = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    if (before !== undefined) seen.delete(name);
    seen.set(name, signature);
    if (seen.size > MAX_SEEN) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    if (event === "rename") return true;
    // An mtime can move backwards, for instance after saving a file copied from a machine with a fast clock.
    return before === undefined ? info.mtimeMs >= started || info.ctimeMs >= started : signature !== before;
  };
}
