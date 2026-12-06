// Files the engine names by full path, in a project the page knows by its root. On Windows those are written with `\`.

/** `file`'s path inside `root`, with `/` between folders; undefined when it isn't inside. */
export function within(root: string, file: string): string | undefined {
  const windows = /^[a-z]:\\|^\\\\/i.test(root);
  const separator = file[root.length];
  if (!file.startsWith(root) || file.length <= root.length + 1 || !(separator === "/" || (windows && separator === "\\"))) return undefined;
  const rest = file.slice(root.length + 1);
  return windows ? rest.replaceAll("\\", "/") : rest;
}
