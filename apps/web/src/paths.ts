// Files the engine names by full path, in a project the page knows by its root. On Windows those are written with `\`.

export const windowsPath = (path: string): boolean => /^[a-z]:[\\/]|^\\\\/i.test(path);
const lastSeparator = (path: string): number => windowsPath(path) ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/");

export const pathName = (path: string): string => path.slice(lastSeparator(path) + 1);
export const pathParent = (path: string): string => path.slice(0, Math.max(0, lastSeparator(path)));

/** Safe folder slug derived from an imported ZIP or folder name; falls back to `my-game` for non-ASCII or dot-only names. */
export function slugOf(name: string): string {
  const cleaned = name
    .replace(/\.zip$/i, "")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "my-game";
}

/** `file`'s path inside `root`, with `/` between folders; undefined when it isn't inside. */
export function within(root: string, file: string): string | undefined {
  const windows = windowsPath(root);
  if (!windows) {
    const cleanRoot = root.replace(/\/+$/, "");
    const separator = file[cleanRoot.length];
    if (!file.startsWith(cleanRoot) || file.length <= cleanRoot.length + 1 || separator !== "/") return undefined;
    return file.slice(cleanRoot.length + 1);
  }
  const cleanRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const cleanFile = file.replace(/\\/g, "/");
  if (
    cleanFile.length <= cleanRoot.length + 1 ||
    cleanFile[cleanRoot.length] !== "/" ||
    cleanFile.slice(0, cleanRoot.length).toLowerCase() !== cleanRoot.toLowerCase()
  )
    return undefined;
  return cleanFile.slice(cleanRoot.length + 1);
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
  const external = rawDir.startsWith("..") || rawDir.startsWith("/") || /^[a-z]:(?:\/|$)/i.test(rawDir);
  const segments = rawDir.split("/").filter((seg) => seg && seg !== "." && seg !== "..");
  if (!segments.length) return { name };
  const dir = external ? `…/${segments.slice(-1)[0]}` : segments.length > 2 ? `…/${segments.slice(-2).join("/")}` : segments.join("/");
  return { name, dir };
}

/** Normalizes a project-relative path (resolving `.` and `..`), returning undefined if it escapes the project root. */
function normalizeRelative(raw: string): string | undefined {
  const parts: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length ? parts.join("/") : undefined;
}

/** A Markdown link or image's file in the project, relative to `root` (and optional `baseDir` folder): not a URL, not outside the project. */
export function projectFile(
  target: string,
  root?: string,
  baseDir?: string,
  knownFiles?: ReadonlySet<string>,
): string | undefined {
  let file = target.replace(/^<|>$/g, "").replace(/[#?].*$/, "");
  try {
    file = decodeURIComponent(file);
  } catch {}
  if (file.startsWith("file://")) file = file.slice(7);
  let fromRoot = false;
  if (root) {
    const inside = within(root, file);
    if (inside !== undefined) {
      file = inside;
      fromRoot = true;
    }
  }
  file = file.replace(/\\/g, "/");
  if (!file || /^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith("/")) return undefined;
  const dir = !fromRoot && baseDir ? baseDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
  // Engine media paths (.ohmygame/...) are always project-root-relative even from a document in a subfolder.
  if (!dir || file.toLowerCase().startsWith(".ohmygame/")) return normalizeRelative(file);
  const explicitRelative = file.startsWith("./") || file.startsWith("../") || file === "." || file === "..";
  const againstDir = normalizeRelative(`${dir}/${file}`);
  if (explicitRelative) return againstDir;
  if (knownFiles && (!againstDir || !knownFiles.has(againstDir))) {
    const direct = normalizeRelative(file);
    if (direct && knownFiles.has(direct)) return direct;
  }
  return againstDir;
}

/** Resolves a preview bridge `where` location (e.g. `/src/main.js:42`) to a project file when it exists in `files`. */
export function previewErrorFile(where: string | undefined, files: readonly { path: string }[] | undefined): string | undefined {
  if (!where || !files?.length) return undefined;
  let candidate = where.trim();
  if (!candidate.startsWith("/")) return undefined;
  candidate = candidate.replace(/(?::\d+)+$/, "").replace(/[?#].*$/, "").replace(/^\/+/, "");
  try {
    candidate = decodeURIComponent(candidate);
  } catch {}
  if (!candidate || candidate.split("/").includes("..")) return undefined;
  const exact = files.find((file) => file.path === candidate);
  if (exact) return exact.path;
  const lower = candidate.toLowerCase();
  return files.find((file) => file.path.toLowerCase() === lower)?.path;
}
