// Files the engine names by full path, in a project the page knows by its root. On Windows those are written with `\`.

const windowsPath = (path: string): boolean => /^[a-z]:[\\/]|^\\\\/i.test(path);
const lastSeparator = (path: string): number => windowsPath(path) ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/");

export const pathName = (path: string): string => path.slice(lastSeparator(path) + 1);
export const pathParent = (path: string): string => path.slice(0, Math.max(0, lastSeparator(path)));

/** `file`'s path inside `root`, with `/` between folders; undefined when it isn't inside. */
export function within(root: string, file: string): string | undefined {
  const windows = windowsPath(root);
  const separator = file[root.length];
  if (!file.startsWith(root) || file.length <= root.length + 1 || !(separator === "/" || (windows && separator === "\\"))) return undefined;
  const rest = file.slice(root.length + 1);
  return windows ? rest.replaceAll("\\", "/") : rest;
}

/** Splits a file path so its filename stays sharp in narrow panes while long or external directories elide gently. */
export function formatTargetPath(target: string): { name: string; dir?: string } {
  if (target.includes(", ")) {
    const names = target
      .split(", ")
      .map((each) => each.trim().replace(/\\/g, "/").replace(/\/+$/, "").split("/").at(-1) || each.trim())
      .filter(Boolean);
    return { name: names.join(", ") || target };
  }
  const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return { name: normalized || target };
  const name = normalized.slice(slash + 1) || normalized;
  const rawDir = normalized.slice(0, slash);
  const external = rawDir.startsWith("..") || rawDir.startsWith("/");
  const segments = rawDir.split("/").filter((seg) => seg && seg !== "." && seg !== "..");
  if (!segments.length) return { name };
  const dir = external ? `…/${segments.slice(-1)[0]}` : segments.length > 2 ? `…/${segments.slice(-2).join("/")}` : segments.join("/");
  return { name, dir };
}
