import { fitCopiedCanvasViews } from "./canvas-workspace.js";
import { createReadStream, createWriteStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import type { ProjectCoverMode, ProjectState } from "../shared/contracts.js";
import {
  PROJECT_ARCHIVE_COVER,
  PROJECT_ARCHIVE_LOGO,
  PROJECT_ARCHIVE_FORMAT,
  PROJECT_ARCHIVE_MANIFEST,
  PROJECT_ARCHIVE_MAX_BYTES,
  PROJECT_ARCHIVE_MAX_ENTRIES,
  PROJECT_ARCHIVE_SETTING_KEYS,
  PROJECT_ARCHIVE_VERSION,
  PROJECT_ARCHIVE_WORKSPACE,
  PROJECT_SETTING_KEYS,
  PROJECT_SETTING_KINDS,
  projectSettings,
  projectSettingsFileText,
  type ProjectArchiveManifest,
  type ProjectArchiveSettings,
  type ProjectSettings,
} from "../shared/project-archive.js";
import { PROJECT_FILE_NAME } from "../shared/project-file.js";
import { PROJECT_SKILLS_FOLDER, SKILL_STAGING_PREFIX } from "../shared/skills.js";
import { defaultProjectName } from "../shared/project-names.js";
import { isProjectType } from "../shared/project-runtime.js";
import {
  extractArchive,
  type ArchiveExtractionFailure,
} from "./archive-extraction.js";
import { compressArchiveFile } from "./archive-compression.js";
import { sniffImageType } from "./image-format.js";
import { MAX_PROJECT_COVER_BYTES, MAX_PROJECT_LOGO_BYTES } from "./project-covers.js";
import { realFolders } from "./project-layout.js";
import type { ProjectManager } from "./projects.js";
import { refreshStoryGuides } from "./story-guides.js";
import {
  AUTOMATIC_COVER_FILE,
  MEDIA_JOBS_DIRECTORY,
  PROJECT_BUILD_DIRECTORY,
  PROJECT_LOCAL_DIRECTORY,
  PROJECT_SETTINGS_FILE,
  PROJECT_SETTINGS_VERSION,
} from "../shared/project-layout.js";

// Finder adds these to the ZIP files it makes; neither is the project's.
const MAC_RESOURCE_FOLDER = "__MACOSX";
const IGNORED_AT_ROOT = new Set([MAC_RESOURCE_FOLDER, ".DS_Store"]);

// Dependencies and version control are left out wherever they are, as are
// environment files, which usually hold secrets. Build output, caches and
// OhMyGame's files for this computer are left out at the workspace root only,
// like in checkpoints. The rest of `.ohmygame/` is kept: asset metadata and
// previews must travel with the assets they describe.
const EXCLUDED_ANYWHERE = new Set(["node_modules", ".git"]);
const EXCLUDED_AT_ROOT = new Set([
  "dist",
  "build",
  "out",
  ".godot",
  PROJECT_LOCAL_DIRECTORY,
  PROJECT_BUILD_DIRECTORY,
  ".ohmygame-install-pending",
  // compat: since beta.5.5, remove from beta.7 and 2026-12-06. Projects kept agent attachments in `.data/`.
  ".data/agent-attachments",
  MEDIA_JOBS_DIRECTORY,
  // compat: since beta.5.13, remove from beta.7 and 2027-01-05. The canvas kept its generation history here.
  "canvas/jobs.json",
]);
const SKIPPED_ON_IMPORT_AT_ROOT = new Set([
  PROJECT_LOCAL_DIRECTORY,
  PROJECT_BUILD_DIRECTORY,
  ".ohmygame-install-pending",
]);
// The images an archive's `.ohmygame/` may hold, with their largest size. One that is larger or is not a WebP image
// is dropped on import: an automatic cover is captured again, and the default icon replaces a logo.
const ARCHIVE_IMAGES: ReadonlyArray<readonly [string, number]> = [
  [".ohmygame/cover.webp", MAX_PROJECT_COVER_BYTES],
  [".ohmygame/cover-frozen.webp", MAX_PROJECT_COVER_BYTES],
  [AUTOMATIC_COVER_FILE, MAX_PROJECT_COVER_BYTES],
  [".ohmygame/logo.webp", MAX_PROJECT_LOGO_BYTES],
];

/** What an import found: the first version's manifest, or one made from the folder's settings or an old story. */
type ArchiveManifest = Omit<ProjectArchiveManifest, "project"> & {
  project: ProjectSettings | ProjectArchiveSettings;
  rootIsWorkspace: boolean;
  /** Made by something else than OhMyGame, with no settings. */
  plain?: boolean;
};

const EXTRACTION_ERRORS: Record<ArchiveExtractionFailure, string> = {
  "invalid-zip": "The file is not a valid ZIP archive.",
  unreadable: "The project archive could not be read.",
  "too-large": "The project archive is too large.",
  "invalid-path": "The project archive contains an invalid path.",
  "symbolic-link": "The project archive contains a symbolic link.",
  "duplicate-path": "The project archive contains the same path twice.",
};

export interface ProjectArchiveLimits {
  maxBytes: number;
  maxEntries: number;
}

const DEFAULT_LIMITS: ProjectArchiveLimits = {
  maxBytes: PROJECT_ARCHIVE_MAX_BYTES,
  maxEntries: PROJECT_ARCHIVE_MAX_ENTRIES,
};
const SIZE_CHECK_CONCURRENCY = 32;

export class ProjectArchiveError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** Whether a workspace-relative path stays out of project archives. */
export function excludedFromProjectArchive(relativePath: string): boolean {
  return relativePath.startsWith(`${PROJECT_SKILLS_FOLDER}/${SKILL_STAGING_PREFIX}`) || matchesPath(relativePath, EXCLUDED_AT_ROOT, true);
}

/**
 * Whether an import skips a workspace-relative path. Only version control,
 * dependencies, plugin builds and OhMyGame's files for another computer are
 * skipped: whatever else a hand-made archive holds was put there on purpose.
 */
function skippedOnImport(relativePath: string): boolean {
  return matchesPath(relativePath, SKIPPED_ON_IMPORT_AT_ROOT, false);
}

function matchesPath(
  relativePath: string,
  atRoot: ReadonlySet<string>,
  environmentFiles: boolean,
): boolean {
  const segments = relativePath.split("/").filter(Boolean);
  return segments.some((segment, index) => {
    // Many file systems ignore case, and there `.Git` is the same folder as `.git`.
    const name = segment.toLowerCase();
    return (
      EXCLUDED_ANYWHERE.has(name) ||
      (environmentFiles && name.startsWith(".env")) ||
      atRoot.has(segments.slice(0, index + 1).join("/"))
    );
  });
}

interface ArchiveFile {
  path: string;
  /** A generated file's contents, or an existing file's absolute path. */
  source: Buffer | string;
}

interface PreparedArchiveFile extends ArchiveFile {
  size: number;
  mode?: number;
}

/** Builds an archive on disk before downloading, so both import size limits
 * are checked before returning a response. The temporary copy is removed
 * when the download ends or is cancelled. */
export async function exportProjectArchive(
  project: ProjectState,
  options: {
    limits?: ProjectArchiveLimits;
  } = {},
): Promise<Readable> {
  if (project.workspaceAvailable === false) {
    throw new ProjectArchiveError("The project folder is not available.", 409);
  }
  const files = await archiveFiles(project.workspacePath);
  // The settings are written as the project has them now, whatever the folder's copy says.
  const entries: ArchiveFile[] = [
    {
      path: PROJECT_SETTINGS_FILE,
      source: Buffer.from(projectSettingsFileText(projectSettings(project)), "utf8"),
    },
  ];
  for (const file of files) {
    if (file === PROJECT_SETTINGS_FILE) continue;
    entries.push({
      path: file,
      source: path.join(project.workspacePath, ...file.split("/")),
    });
  }
  // Like every other file, it goes only when it and the folders it is in are no symbolic links.
  const automaticCover = path.join(project.workspacePath, ...AUTOMATIC_COVER_FILE.split("/"));
  if (
    (await realFolders(project.workspacePath, path.posix.dirname(AUTOMATIC_COVER_FILE))) &&
    (await lstat(automaticCover).then((stats) => stats.isFile(), () => false))
  ) {
    entries.push({ path: AUTOMATIC_COVER_FILE, source: automaticCover });
  }
  const limits = options.limits ?? DEFAULT_LIMITS;
  const prepared = await prepareArchiveFiles(entries, limits);
  const staging = await mkdtemp(
    path.join(tmpdir(), "ohmygame-project-export-"),
  );
  try {
    const zip = new ZipFile();
    const output = zip.outputStream as Readable;
    // yazl reports unreadable files on the ZipFile instead of its output.
    zip.on("error", (error: Error) => output.destroy(error));
    const archivePath = path.join(staging, "project.zip");
    const written = pipeline(
      output,
      byteLimit(limits.maxBytes, exportTooLarge),
      createWriteStream(archivePath, { flags: "wx" }),
    );
    // Await the pipeline even if adding an entry fails synchronously.
    try {
      for (const file of prepared) {
        const { source } = file;
        const entry = {
          mtime: new Date(1980, 0, 2),
          forceDosTimestamp: true,
          compress: compressArchiveFile(file.path),
          mode: file.mode,
        };
        if (Buffer.isBuffer(source)) zip.addBuffer(source, file.path, entry);
        // Enforce the size inspected above if a file changes during export.
        else
          zip.addReadStreamLazy(
            file.path,
            { ...entry, size: file.size },
            (done) => {
              const input = createReadStream(source);
              input.once("error", (error: Error) => output.destroy(error));
              const cancel = () => input.destroy();
              output.once("close", cancel);
              input.once("close", () => output.off("close", cancel));
              done(null, input);
            },
          );
      }
      zip.end();
    } catch (cause) {
      output.destroy(cause as Error);
    }
    await written;
    const download = createReadStream(archivePath);
    download.once("close", () => {
      void rm(staging, { recursive: true, force: true }).catch(() => {});
    });
    return download;
  } catch (cause) {
    await rm(staging, { recursive: true, force: true });
    throw cause;
  }
}

/**
 * Refuses an export that no import would accept, before anything is streamed.
 * Count generated contents, including the manifest,
 * exactly as the importer counts extracted files.
 */
async function prepareArchiveFiles(
  files: ArchiveFile[],
  limits: ProjectArchiveLimits,
): Promise<PreparedArchiveFile[]> {
  if (files.length > limits.maxEntries) throw exportTooLarge();
  const prepared: PreparedArchiveFile[] = [];
  let bytes = 0;
  for (let index = 0; index < files.length; index += SIZE_CHECK_CONCURRENCY) {
    const batch = await Promise.all(
      files.slice(index, index + SIZE_CHECK_CONCURRENCY).map(async (file) => {
        if (Buffer.isBuffer(file.source))
          return { ...file, size: file.source.length };
        const stats = await stat(file.source);
        return { ...file, size: stats.size, mode: stats.mode };
      }),
    );
    for (const file of batch) {
      bytes += file.size;
      prepared.push(file);
    }
    if (bytes > limits.maxBytes) throw exportTooLarge();
  }
  return prepared;
}

function exportTooLarge(): ProjectArchiveError {
  return new ProjectArchiveError(
    "This project is too large to export: a project archive holds up to 200,000 files and 10 GB.",
    409,
  );
}

// Children are added to one list: spreading a large folder's files into
// push() would exceed the engine's argument limit.
async function archiveFiles(
  root: string,
  relative = "",
  files: string[] = [],
): Promise<string[]> {
  const directory = path.join(root, ...relative.split("/").filter(Boolean));
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink() || excludedFromProjectArchive(child)) continue;
    if (entry.isDirectory()) await archiveFiles(root, child, files);
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

/**
 * Creates a new managed project from an uploaded archive. The upload and its
 * files are staged on disk, never held in memory. Unsafe paths and symbolic
 * links reject the archive. Nothing of a failed import remains.
 */
export async function importProjectArchive(
  projects: ProjectManager,
  upload: Buffer | AsyncIterable<Buffer | string>,
  options: {
    /** Names a project from an archive without settings, usually after its file. */
    name?: string;
    limits?: ProjectArchiveLimits;
    /** Gives a plain folder whose `ohmygame.json` is missing the plugin type its files look like, if any. */
    recognize?: (workspace: string) => Promise<void>;
  } = {},
): Promise<ProjectState> {
  const limits = options.limits ?? DEFAULT_LIMITS;
  const staging = await projects.createImportStaging();
  let project: ProjectState;
  let cover: { contents: Buffer; mode: ProjectCoverMode } | undefined;
  let logo: Buffer | undefined;
  try {
    const archivePath = path.join(staging, "upload.zip");
    await writeUpload(upload, archivePath, limits.maxBytes);
    const extracted = path.join(staging, "archive");
    await mkdir(extracted);
    await extractArchive(archivePath, extracted, {
      ...limits,
      include: (relative) => {
        if (relative === PROJECT_ARCHIVE_MANIFEST) return true;
        if (relative === PROJECT_ARCHIVE_COVER || relative === PROJECT_ARCHIVE_LOGO) return true;
        const [top, ...rest] = relative.split("/");
        if (top === MAC_RESOURCE_FOLDER) return false;
        // The workspace is the root, the first version's `workspace/`, or the one folder a zipped folder holds;
        // which one is known only once it is extracted, so the rules apply at both.
        return [relative, rest.join("/")].every((file) => file === AUTOMATIC_COVER_FILE || !skippedOnImport(file));
      },
      error: (reason) =>
        new ProjectArchiveError(
          EXTRACTION_ERRORS[reason],
          reason === "too-large" ? 413 : 400,
        ),
    });
    await rm(archivePath);
    const { root, folder } = await archiveRoot(extracted);
    // A folder's own `ohmygame-project.json` is one of its files when it has `.ohmygame/settings.json`.
    const manifest =
      (await readFolderManifest(root)) ??
      (await readManifest(root)) ??
      plainManifest(folder ?? options.name);
    const workspace = manifest.rootIsWorkspace
      ? root
      : path.join(root, PROJECT_ARCHIVE_WORKSPACE);
    await mkdir(workspace, { recursive: true });
    if (manifest.plain && !(await exists(path.join(workspace, PROJECT_FILE_NAME)))) await options.recognize?.(workspace);
    for (const [image, maxBytes] of ARCHIVE_IMAGES) {
      const file = path.join(workspace, ...image.split("/"));
      if (!(await readArchiveImage(file, maxBytes))) await rm(file, { force: true });
    }
    if (manifest.cover) {
      // A missing, oversized or damaged cover is replaced by the next automatic capture.
      const coverPath = path.join(root, PROJECT_ARCHIVE_COVER);
      const size = await stat(coverPath).then(
        (stats) => (stats.isFile() ? stats.size : Infinity),
        () => Infinity,
      );
      const contents =
        size <= MAX_PROJECT_COVER_BYTES ? await readFile(coverPath) : undefined;
      if (contents && sniffImageType(contents) === "image/webp") {
        cover = { contents, mode: manifest.cover.mode };
      }
    }
    if (manifest.project.appearance?.logo && !manifest.rootIsWorkspace) {
      logo = await readArchiveImage(path.join(root, PROJECT_ARCHIVE_LOGO), MAX_PROJECT_LOGO_BYTES);
    }
    // compat: since beta.5.12, remove from beta.7 and 2026-12-27. A story's guides stop describing the Story editor.
    await refreshStoryGuides(workspace);
    // compat: since beta.5.13, remove from beta.7 and 2027-01-05, with fitCopiedCanvasViews. A version 1 board keeps the view of the computer it was exported from.
    await fitCopiedCanvasViews(workspace);
    project = await projects.import(workspace, manifest.project);
  } finally {
    // The project may already exist, so a failed cleanup must not fail the
    // import; the next start removes what is left of the staging folder.
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
  try {
    if (cover) await projects.setCover(project.id, cover.contents, cover.mode);
    // A logo the archive names but does not hold falls back to the default icon.
    if (project.appearance?.logo && (logo || !(await projects.logo(project.id)))) await projects.setLogo(project.id, logo);
    return await projects.refreshPreviewReadiness(project.id);
  } catch (error) {
    await projects.delete(project.id);
    throw error;
  }
}

/**
 * The folder an archive holds: its root, or the one folder in it, as a ZIP
 * file made from a folder has. That folder names the project.
 */
async function archiveRoot(extracted: string): Promise<{ root: string; folder?: string }> {
  const entries = async (folder: string) => (await readdir(folder, { withFileTypes: true })).filter((entry) => !IGNORED_AT_ROOT.has(entry.name));
  const top = await entries(extracted);
  const [only] = top;
  const unwrapped = top.length === 1 && only!.isDirectory() && !only!.name.startsWith(".") && only!.name !== PROJECT_ARCHIVE_WORKSPACE
    ? { root: path.join(extracted, only!.name), folder: only!.name } : { root: extracted };
  if (!(await entries(unwrapped.root)).length) throw new ProjectArchiveError("The ZIP archive is empty.");
  return unwrapped;
}

/**
 * Any other archive holds a project's files as they are: the type its
 * `ohmygame.json` names, or a web game when it has none.
 */
function plainManifest(name: string | undefined): ArchiveManifest {
  return {
    format: PROJECT_ARCHIVE_FORMAT,
    version: PROJECT_ARCHIVE_VERSION,
    // compat: since beta.4.14, kept for archives until a major version (docs/compatibility.md). An Interactive Story's
    // project file from earlier versions has no settings, so the renderer passes its name; see also renderer/api.ts.
    project: { name: name?.trim() || defaultProjectName("web-game") },
    rootIsWorkspace: true,
    plain: true,
  };
}

/** The settings of an archive of the project folder, from its `.ohmygame/settings.json`. */
async function readFolderManifest(root: string): Promise<ArchiveManifest | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(root, ...PROJECT_SETTINGS_FILE.split("/")), "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProjectArchiveError("The project settings are not valid JSON.");
  }
  if (isRecord(value) && typeof value.version === "number" && value.version > PROJECT_SETTINGS_VERSION) {
    throw new ProjectArchiveError(
      "This project was exported by a newer version of OhMyGame. Update OhMyGame to import it.",
    );
  }
  if (!isRecord(value) || value.version !== PROJECT_SETTINGS_VERSION) {
    throw new ProjectArchiveError("The project settings are invalid.");
  }
  if (value.kind !== undefined && !(PROJECT_SETTING_KINDS as readonly unknown[]).includes(value.kind)) {
    throw new ProjectArchiveError("The project settings are invalid.");
  }
  // The type is the one the folder's `ohmygame.json` names, read when the project is created.
  const project = Object.fromEntries(
    [...PROJECT_SETTING_KEYS, "kind"].filter((key) => value[key] !== undefined).map((key) => [key, value[key]]),
  ) as unknown as ProjectSettings;
  return { format: PROJECT_ARCHIVE_FORMAT, version: PROJECT_ARCHIVE_VERSION, project, rootIsWorkspace: true };
}

/** The settings an archive names, checked like saved project settings when the project is created. */
function archiveSettings(settings: Record<string, unknown>): ProjectArchiveSettings {
  // compat: since beta.5.12, kept for archives until a major version (docs/compatibility.md). An Interactive Story is a web game now.
  if (settings.type === "interactive-story") settings = { ...settings, type: "web-game" };
  if (!isProjectType(settings.type)) {
    throw new ProjectArchiveError("The project type is not supported.");
  }
  return Object.fromEntries(
    PROJECT_ARCHIVE_SETTING_KEYS.filter(
      (key) => settings[key] !== undefined,
    ).map((key) => [key, settings[key]]),
  ) as unknown as ProjectArchiveSettings;
}

async function readManifest(
  root: string,
): Promise<ArchiveManifest | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(root, PROJECT_ARCHIVE_MANIFEST), "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProjectArchiveError("The project manifest is not valid JSON.");
  }
  if (!isRecord(value) || value.format !== PROJECT_ARCHIVE_FORMAT) {
    throw new ProjectArchiveError(
      "The file is not an OhMyGame project archive.",
    );
  }
  if (
    typeof value.version === "number" &&
    value.version > PROJECT_ARCHIVE_VERSION
  ) {
    throw new ProjectArchiveError(
      "This project was exported by a newer version of OhMyGame. Update OhMyGame to import it.",
    );
  }
  if (value.version !== PROJECT_ARCHIVE_VERSION || !isRecord(value.project)) {
    throw new ProjectArchiveError("The project manifest is invalid.");
  }
  const project = archiveSettings(value.project);
  const mode = isRecord(value.cover) ? value.cover.mode : undefined;
  return {
    format: PROJECT_ARCHIVE_FORMAT,
    version: PROJECT_ARCHIVE_VERSION,
    project,
    rootIsWorkspace: false,
    ...(mode === "auto" || mode === "custom" ? { cover: { mode } } : {}),
  };
}

async function writeUpload(
  upload: Buffer | AsyncIterable<Buffer | string>,
  destination: string,
  maxBytes: number,
): Promise<void> {
  await pipeline(
    Readable.from(Buffer.isBuffer(upload) ? [upload] : upload),
    byteLimit(
      maxBytes,
      () => new ProjectArchiveError("The project archive is too large.", 413),
      () => new ProjectArchiveError("Choose a project archive to import."),
    ),
    createWriteStream(destination, { flags: "wx" }),
  );
}

/** Counts actual bytes without buffering the stream. */
function byteLimit(
  maxBytes: number,
  error: () => Error,
  emptyError?: () => Error,
): Transform {
  let size = 0;
  return new Transform({
    transform(value: Buffer | string, _encoding, callback) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      size += chunk.length;
      if (size > maxBytes) {
        callback(error());
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      callback(size === 0 ? emptyError?.() : undefined);
    },
  });
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A WebP image packed with the project, or undefined when it is missing, too large or damaged. */
async function readArchiveImage(file: string, maxBytes: number): Promise<Buffer | undefined> {
  const size = await stat(file).then((stats) => (stats.isFile() ? stats.size : Infinity), () => Infinity);
  if (size > maxBytes) return undefined;
  const contents = await readFile(file);
  return sniffImageType(contents) === "image/webp" ? contents : undefined;
}
