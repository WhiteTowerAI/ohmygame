// Files the engine names by full path, in a project the page knows by its root. On Windows those are written with `\`.

export const windowsPath = (path: string): boolean => /^[a-z]:[\\/]|^\\\\/i.test(path);
const usesBackslash = (path: string): boolean => windowsPath(path) || path.startsWith("~\\");
const lastSeparator = (path: string): number => usesBackslash(path) ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/");
const uncShareRoot = (path: string): boolean => /^\\\\[^\\/]+[\\/][^\\/]+$/i.test(path);

/** Trims a user-typed/pasted path and strips matching outer quotes (such as Windows Explorer "Copy as path"). */
export function cleanTypedPath(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function trimTrailing(path: string): string {
  if (usesBackslash(path)) {
    const trimmed = path.replace(/[\\/]+$/, "");
    return /^[a-z]:$/i.test(trimmed) ? `${trimmed}${path[2] ?? "\\"}` : trimmed;
  }
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

export function pathName(path: string): string {
  const trimmed = trimTrailing(path);
  return trimmed.slice(lastSeparator(trimmed) + 1);
}

export function pathParent(path: string): string {
  const trimmed = trimTrailing(path);
  if (uncShareRoot(trimmed)) return trimmed;
  const sep = lastSeparator(trimmed);
  if (sep < 0) return "";
  if (sep === 0 && trimmed.startsWith("/")) return "/";
  const parent = trimmed.slice(0, sep);
  if (/^[a-z]:$/i.test(parent)) return `${parent}${trimmed[sep]}`;
  return parent;
}

/** Whether `a` and `b` refer to the same path, normalizing separators (and case for Windows drive/UNC paths). */
export function samePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (windowsPath(a) || windowsPath(b)) {
    const clean = (value: string) => {
      const normalized = value.replace(/\\/g, "/");
      const trimmed = normalized.replace(/\/+$/, "");
      return (/^[a-z]:$/i.test(trimmed) ? `${trimmed}/` : trimmed).toLowerCase();
    };
    return clean(a) === clean(b);
  }
  const clean = (value: string) => (value.length > 1 ? value.replace(/\/+$/, "") || "/" : value);
  return clean(a) === clean(b);
}

/** Joins a child `name` onto `dir`, preserving `\` when `dir` uses Windows backslashes. */
export function joinPath(dir: string, name: string): string {
  if (!dir.trim()) return name;
  const sep = (windowsPath(dir) || dir.startsWith("~\\")) && dir.includes("\\") ? "\\" : "/";
  return /[\\/]$/.test(dir) ? `${dir}${name}` : `${dir}${sep}${name}`;
}

/** Whether `name` cannot be a single project folder name (slashes, traversal, Windows-illegal characters, trailing dot/space, or device names). */
export function isInvalidFolderName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\\0]/.test(trimmed)) return true;
  if (/[<>:"|?*]/.test(trimmed) || [...trimmed].some((char) => char < " ")) return true;
  if (/[. ]$/.test(trimmed)) return true;
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\.|$)/i.test(trimmed)) return true;
  return false;
}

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
  if (!root || !file) return undefined;
  const windows = windowsPath(root);
  if (!windows) {
    const cleanRoot = root.replace(/\/+$/, "");
    if (!cleanRoot) return undefined;
    const separator = file[cleanRoot.length];
    if (!file.startsWith(cleanRoot) || file.length <= cleanRoot.length + 1 || separator !== "/") return undefined;
    const relative = file.slice(cleanRoot.length + 1);
    return relative.split("/").some((segment) => segment === "..") ? undefined : relative;
  }
  const cleanRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleanRoot) return undefined;
  const cleanFile = file.replace(/\\/g, "/");
  if (
    cleanFile.length <= cleanRoot.length + 1 ||
    cleanFile[cleanRoot.length] !== "/" ||
    cleanFile.slice(0, cleanRoot.length).toLowerCase() !== cleanRoot.toLowerCase()
  )
    return undefined;
  const relative = cleanFile.slice(cleanRoot.length + 1);
  return relative.split("/").some((segment) => segment === "..") ? undefined : relative;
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

/** Shortens an absolute local folder path for compact metadata (`~/Git/lase`, or `…/parent/name` outside home). */
export function shortFolderPath(folder: string): string {
  const normalized = folder.replace(/\\/g, "/").replace(/\/+$/, "");
  const homeMatch = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(\/.*)?$/i.exec(normalized);
  if (homeMatch) {
    const rest = (homeMatch[1] ?? "").replace(/^\/+/, "");
    return rest ? `~/${rest}` : "~";
  }
  const { name, dir } = formatTargetPath(normalized);
  return dir ? `${dir}/${name}` : name;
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

function hasDisallowedSuffixChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

/** Extracts a sanitized `?query` / `#hash` navigation suffix from a Markdown link target, if any. */
function extractTargetSuffix(rawTarget: string): string | undefined {
  const cleaned = rawTarget.replace(/^<|>$/g, "");
  const index = cleaned.search(/[?#]/);
  if (index < 0) return undefined;
  const suffix = cleaned.slice(index);
  if (!suffix || hasDisallowedSuffixChar(suffix)) return undefined;
  return suffix;
}

/** A Markdown link or image's file in the project, relative to `root` (and optional `baseDir` folder), plus any `?query`/`#hash` suffix. */
export function projectFileTarget(
  target: string,
  root?: string,
  baseDir?: string,
  knownFiles?: ReadonlySet<string>,
): { file: string; suffix?: string } | undefined {
  const suffix = extractTargetSuffix(target);
  let file = target.replace(/^<|>$/g, "").replace(/[#?].*$/, "");
  try {
    file = decodeURIComponent(file);
  } catch {}
  if (/^file:\/\/\/(?=[a-zA-Z]:)/i.test(file)) file = file.slice(8);
  else if (/^file:\/\//i.test(file)) file = file.slice(7);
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
  let resolved: string | undefined;
  if (!dir || file.toLowerCase().startsWith(".ohmygame/")) resolved = normalizeRelative(file);
  else {
    const explicitRelative = file.startsWith("./") || file.startsWith("../") || file === "." || file === "..";
    const againstDir = normalizeRelative(`${dir}/${file}`);
    if (explicitRelative) resolved = againstDir;
    else if (knownFiles && (!againstDir || !knownFiles.has(againstDir))) {
      const direct = normalizeRelative(file);
      resolved = direct && knownFiles.has(direct) ? direct : againstDir;
    } else {
      resolved = againstDir;
    }
  }
  return resolved ? { file: resolved, ...(suffix ? { suffix } : {}) } : undefined;
}

/** A Markdown link or image's file in the project, relative to `root` (and optional `baseDir` folder): not a URL, not outside the project. */
export function projectFile(
  target: string,
  root?: string,
  baseDir?: string,
  knownFiles?: ReadonlySet<string>,
): string | undefined {
  return projectFileTarget(target, root, baseDir, knownFiles)?.file;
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

/** A single in-project file path targeted by a `read`, `write`, or `edit` step, normalized for opening and previewing. */
export function stepProjectFile(step: { action?: string; target?: string } | undefined): string | undefined {
  const { action, target } = step ?? {};
  if (!target || (action !== "read" && action !== "write" && action !== "edit")) return undefined;
  const trimmed = target.trim();
  if (
    !trimmed ||
    trimmed.includes(", ") ||
    trimmed.startsWith("/") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    windowsPath(trimmed) ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
  )
    return undefined;
  return normalizeRelative(trimmed.replaceAll("\\", "/"));
}

/**
 * Resolves a project-relative HTML file to its path relative to the active preview root (`served`, or the project
 * root when omitted). Returns undefined for non-HTML files, paths escaping the root, files outside `served` (such as
 * unbuilt source HTML when `dist/` is served), or internal `.git`/`.ohmygame` paths when serving the project root.
 */
export function previewPagePath(filePath: string, served?: string): string | undefined {
  const normalized = normalizeRelative(filePath.replaceAll("\\", "/"));
  if (!normalized || !/\.html?$/i.test(normalized)) return undefined;
  const lower = normalized.toLowerCase();
  if (lower.startsWith(".git/") || lower.startsWith(".ohmygame/chats/")) return undefined;
  if (served) {
    const cleanServed = normalizeRelative(served.replaceAll("\\", "/"));
    if (!cleanServed) return undefined;
    const prefix = `${cleanServed}/`;
    if (normalized.length <= prefix.length) return undefined;
    if (normalized.startsWith(prefix)) return normalized.slice(prefix.length);
    return undefined;
  }
  if (lower.startsWith(".ohmygame/")) return undefined;
  return normalized;
}

/** Resolves a preview sub-path onto a preview base URL while enforcing same-origin. */
export function previewPageUrl(baseUrl: string | undefined, subPath: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  if (!subPath) return baseUrl;
  try {
    const base = new URL(baseUrl);
    const encoded = subPath
      .split("/")
      .filter(Boolean)
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    if (!encoded) return baseUrl;
    const target = new URL(encoded, base);
    return target.origin === base.origin ? target.href : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `filePath` is an ordinary project HTML document eligible for standalone static preview (excluding dotfiles and `node_modules`). */
export function isPreviewableHtmlFile(filePath: string): boolean {
  const normalized = normalizeRelative(filePath.replaceAll("\\", "/"));
  if (!normalized || !/\.html?$/i.test(normalized)) return false;
  return normalized.split("/").every((segment) => segment.length > 0 && !segment.startsWith(".") && segment.toLowerCase() !== "node_modules");
}

const DOWNLOADABLE_ARTIFACT = /\.(?:dmg|pkg|zip|tar|gz|tgz|xz|bz2|7z|rar|exe|msi|appimage|apk|aab|ipa|deb|rpm)$/i;

/** Whether `filePath` is a packaged binary, archive, or installer deliverable (rather than readable source or media). */
export function isDownloadableArtifact(filePath: string): boolean {
  const normalized = normalizeRelative(filePath.replaceAll("\\", "/"));
  return Boolean(normalized && DOWNLOADABLE_ARTIFACT.test(normalized));
}

/** Whether `filePath` points to a macOS `.app` bundle directory. */
export function isAppBundle(filePath: string): boolean {
  const normalized = normalizeRelative(filePath.replaceAll("\\", "/"));
  return Boolean(normalized && /\.app$/i.test(normalized));
}

export type ProjectHtmlRole = "game-entry" | "source-template" | "document" | "game-subpage" | "unsupported";

/**
 * Classifies how a project HTML file should open by default using authoritative project/preview state:
 * - `"game-entry"`: the active project's playable main `index.html` (focus Game panel).
 * - `"source-template"`: an unbuilt source HTML (e.g. root `index.html` or `src/*.html` when serving `dist/`).
 * - `"document"`: an independent HTML artifact (e.g. `release/offline.html`, `reports/audit.html`, `dist/demo.html`) opened in Files Preview.
 * - `"game-subpage"`: a dotfolder build HTML reachable only through the active Game preview server (e.g. `.ohmygame/build/web/sub.html`).
 * - `"unsupported"`: non-HTML or restricted internal paths (`.git/`, `.ohmygame/chats/`, etc.).
 */
export function classifyProjectHtml(
  filePath: string,
  options: { served?: string; previewResolved?: boolean; hasMainPage?: boolean; pluginProject?: boolean; taptapMaker?: boolean } = {},
): ProjectHtmlRole {
  const normalized = normalizeRelative(filePath.replaceAll("\\", "/"));
  if (!normalized || !/\.html?$/i.test(normalized)) return "unsupported";
  const lower = normalized.toLowerCase();
  const canGame = !options.pluginProject && !options.taptapMaker;
  const subPath = canGame && options.previewResolved !== false ? previewPagePath(normalized, options.served) : undefined;
  if (subPath === "index.html" && options.hasMainPage) return "game-entry";
  if (options.served && !subPath && (lower === "index.html" || lower.startsWith("src/"))) return "source-template";
  if (isPreviewableHtmlFile(normalized)) return "document";
  if (subPath) return "game-subpage";
  return "unsupported";
}

/** Appends a sanitized `?query` / `#hash` suffix onto an isolated HTML preview URL while keeping origin and pathname fixed. */
export function appendDocumentSuffix(baseUrl: string, suffix: string | undefined): string {
  if (!suffix || !/^[?#]/.test(suffix) || hasDisallowedSuffixChar(suffix)) return baseUrl;
  try {
    const base = new URL(baseUrl);
    const target = new URL(suffix, base);
    return target.origin === base.origin && target.pathname === base.pathname ? target.href : baseUrl;
  } catch {
    return baseUrl;
  }
}
