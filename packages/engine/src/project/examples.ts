// Example games to start from (`omg examples`, `omg new --example`): finished games from WhiteTowerAI/ohmygame-examples,
// the ones OhMyGame offers. The catalog and covers ship with the engine; each game's files are downloaded when
// someone starts from it, from where OhMyGame publishes them (the examples.url setting): a manifest for the pinned
// commit gives each archive's SHA-256 and size, and the archive is named by its SHA-256. Downloads are checked,
// unpacked into <home>/examples/<commit>/, and kept for the next project. Setting examples.url (OMG_EXAMPLES_URL) to a
// local ohmygame-examples checkout reads catalog.json, covers and game folders straight from disk.
//
// Games built with Vite (`build`) also have a "play" archive, their built game: it goes into the project's dist/, so
// the game plays at once, before anything is installed; the project's own build makes it again after a change.
import { createHash } from "node:crypto";
import { constants as fsConstants, createWriteStream, existsSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { EngineError } from "../core/errors.ts";
import { fetchWithRetry, netFetch, readResponseBytes, ResponseTooLargeError } from "../core/network.ts";
import { expandTilde, isInsidePath, samePath } from "../core/relative.ts";
import { unzipFile } from "../core/zip.ts";
import { buildGame, builtFolder } from "../share/pack.ts";
import { createArchiveTempDir, startFrom } from "./archive.ts";
import { projectFiles } from "./contents.ts";
import { projectPluginsFrom } from "./paths.ts";

export const EXAMPLES = path.join(import.meta.dirname, "examples");
export const DEFAULT_EXAMPLES_URL = "https://updates.ohmygame.ai/desktop/examples-v1/";
const MAX_ARCHIVE_BYTES = 256 * 1_048_576;
const MAX_MANIFEST_BYTES = 64 * 1024;
const TIMEOUT_MS = 5 * 60_000;

export const isExamplesUrl = (source: string): boolean => /^https?:\/\//.test(source);

export interface Example {
  id: string;
  name: string;
  description: string;
  /** Built with Vite: comes with its built game for dist/. */
  build?: boolean;
  /** Plugins to star in ohmygame.json when starting a project from this example. */
  plugins?: string[];
}

interface Catalog {
  source: { repository: string; commit: string };
  examples: Example[];
}

interface LocalExample extends Example {
  folder: string;
  cover?: string;
}

function hasBuildScript(folder: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as { scripts?: { build?: unknown } };
    return typeof pkg.scripts?.build === "string" && pkg.scripts.build.trim().length > 0;
  } catch {
    return false;
  }
}

function readLocalCheckout(source: string): { root: string; examples: LocalExample[] } {
  const root = path.resolve(expandTilde(source));
  const catalogFile = path.join(root, "catalog.json");
  let raw: { version?: unknown; examples?: unknown };
  try {
    raw = JSON.parse(readFileSync(catalogFile, "utf8")) as { version?: unknown; examples?: unknown };
  } catch (cause) {
    throw new EngineError("not_found", `Couldn't read ${catalogFile}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (raw.version !== 1 || !Array.isArray(raw.examples)) throw new EngineError("invalid_input", `${catalogFile} is not a valid examples catalog.`);
  const examples: LocalExample[] = [];
  for (const item of raw.examples as Record<string, unknown>[]) {
    if (!item || typeof item !== "object") continue;
    const { id, type, name, description, path: relPath, cover: relCover, plugins: rawPlugins } = item;
    if (typeof id !== "string" || !id || (type !== undefined && type !== "web-game") || typeof name !== "string" || !name || typeof description !== "string" || typeof relPath !== "string" || !relPath) continue;
    const folder = path.resolve(root, relPath);
    if (!isInsidePath(root, folder) || !existsSync(folder)) continue;
    const build = hasBuildScript(folder);
    const plugins = projectPluginsFrom({ plugins: rawPlugins });
    const coverCandidate = typeof relCover === "string" && relCover ? path.resolve(root, relCover) : undefined;
    const cover = coverCandidate && isInsidePath(root, coverCandidate) && existsSync(coverCandidate) ? coverCandidate : undefined;
    examples.push({ id, name, description, ...(build ? { build: true } : {}), ...(plugins.length ? { plugins } : {}), folder, ...(cover ? { cover } : {}) });
  }
  return { root, examples };
}

let loaded: Catalog | undefined;
export function exampleCatalog(source?: string): Catalog {
  if (source && !isExamplesUrl(source)) {
    const local = readLocalCheckout(source);
    return {
      source: { repository: local.root, commit: "local" },
      examples: local.examples.map(({ id, name, description, build, plugins }) => ({ id, name, description, ...(build ? { build } : {}), ...(plugins?.length ? { plugins } : {}) })),
    };
  }
  try {
    loaded ??= JSON.parse(readFileSync(path.join(EXAMPLES, "catalog.json"), "utf8")) as Catalog;
  } catch {
    // An engine packaged without them has none.
    loaded = { source: { repository: "WhiteTowerAI/ohmygame-examples", commit: "" }, examples: [] };
  }
  return loaded;
}

export function coverOf(id: string, source?: string): string | undefined {
  if (source && !isExamplesUrl(source)) {
    const entry = readLocalCheckout(source).examples.find((example) => example.id === id);
    if (!entry) return undefined;
    if (entry.cover) return entry.cover;
    const fallback = path.join(EXAMPLES, `${id}.webp`);
    return existsSync(fallback) ? fallback : undefined;
  }
  return exampleCatalog().examples.some((example) => example.id === id) ? path.join(EXAMPLES, `${id}.webp`) : undefined;
}

const pending = new Map<string, Promise<string>>();

async function localExampleFolder(source: string, id: string, kind: "files" | "play", progress: (message: string) => void): Promise<string> {
  const local = readLocalCheckout(source);
  const entry = local.examples.find((example) => example.id === id);
  if (!entry) throw new EngineError("not_found", `There is no example ${id} in ${local.root}.`);
  if (kind === "files") return entry.folder;
  const built = await builtFolder(entry.folder);
  if (!built) {
    if (!existsSync(path.join(entry.folder, "index.html"))) throw new EngineError("failed", `The ${id} example has no index.html.`);
    return entry.folder;
  }
  if (existsSync(path.join(built.folder, "index.html"))) return built.folder;
  const key = `local-build:${entry.folder}`;
  let building = pending.get(key);
  if (!building) {
    building = (async () => {
      await buildGame(entry.folder, AbortSignal.timeout(TIMEOUT_MS), { install: true, progress });
      const after = await builtFolder(entry.folder);
      if (!after || !existsSync(path.join(after.folder, "index.html"))) throw new EngineError("failed", `Building ${id} finished without an index.html.`);
      return after.folder;
    })().finally(() => pending.delete(key));
    pending.set(key, building);
  }
  return building;
}

/** The example's files (or its built game), downloaded once into the engine's home and reused after, or read from a local checkout. */
export function exampleFolder(home: string, base: string, id: string, kind: "files" | "play", progress: (message: string) => void, fetcher: typeof fetch = netFetch): Promise<string> {
  if (!isExamplesUrl(base)) return localExampleFolder(base, id, kind, progress);
  const { commit } = exampleCatalog().source;
  const destination = path.join(home, "examples", commit, id, kind);
  const key = destination;
  let download = pending.get(key);
  if (!download) {
    download = fetchExample(home, destination, base, commit, `${id}/${kind}`, progress, fetcher).finally(() => pending.delete(key));
    pending.set(key, download);
  }
  return download;
}

async function fetchExample(home: string, destination: string, base: string, commit: string, key: string, progress: (message: string) => void, fetcher: typeof fetch): Promise<string> {
  if (await stat(destination).then((found) => found.isDirectory(), () => false)) return destination;
  const folder = new URL(`${commit}/`, base.endsWith("/") ? base : `${base}/`);
  const offline = (cause: unknown) =>
    new EngineError("unavailable", `Couldn't download the example (${cause instanceof Error ? cause.message : String(cause)}). Examples are downloaded the first time they're used; check the connection and try again, or start from a template.`, { retryable: true });
  const openResponse = async (url: URL, limit: number): Promise<Response> => {
    const response = await fetchWithRetry(url, { redirect: "error" }, { fetcher, retries: 2, timeoutMs: TIMEOUT_MS }).catch((cause: unknown) => {
      throw offline(cause);
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw offline(new Error(`${url.href} answered ${response.status}`));
    }
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > limit) {
      await response.body?.cancel().catch(() => {});
      throw offline(new Error(`${url.href} is larger than expected`));
    }
    return response;
  };
  progress("Reading the examples list");
  const manifestUrl = new URL("manifest.json", folder);
  const manifestResponse = await openResponse(manifestUrl, MAX_MANIFEST_BYTES);
  const manifestBytes = await readResponseBytes(manifestResponse, MAX_MANIFEST_BYTES, manifestUrl.href).catch((cause: unknown) => {
    throw offline(cause instanceof ResponseTooLargeError ? new Error(`${manifestUrl.href} is larger than expected`) : cause);
  });
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8")) as { version?: number; commit?: string; archives?: Record<string, { sha256?: string; bytes?: number }> };
  const record = manifest.archives?.[key];
  if (manifest.version !== 1 || manifest.commit !== commit || !record || !/^[0-9a-f]{64}$/.test(record.sha256 ?? "") || !Number.isSafeInteger(record.bytes) || record.bytes! <= 0 || record.bytes! > MAX_ARCHIVE_BYTES)
    throw new EngineError("failed", `The examples download has no valid ${key} for this version of OhMyGame.`);
  progress(`Downloading ${key.split("/")[0]} (${(record.bytes! / 1_048_576).toFixed(1)} MB)`);
  const archiveDir = await createArchiveTempDir(home, "example-");
  const archiveFile = path.join(archiveDir, `${record.sha256}.zip`);
  const staging = `${destination}.partial-${process.pid}`;
  try {
    const archiveUrl = new URL(`${record.sha256}.zip`, folder);
    const response = await openResponse(archiveUrl, record.bytes!);
    const hash = createHash("sha256");
    let received = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > record.bytes!) return done(offline(new Error(`${archiveUrl.href} is larger than expected`)));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const source = response.body
      ? Readable.fromWeb(response.body as import("node:stream/web").ReadableStream)
      : Readable.from([Buffer.from(await response.arrayBuffer())], { objectMode: false });
    try {
      await pipeline(source, verify, createWriteStream(archiveFile, { flags: "wx", mode: 0o600 }));
    } catch (cause) {
      throw cause instanceof EngineError ? cause : offline(cause);
    }
    if (received !== record.bytes || hash.digest("hex") !== record.sha256)
      throw new EngineError("failed", `The download of ${key} doesn't match its SHA-256; nothing was kept.`);
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    await unzipFile(archiveFile, staging, { maxFiles: 20_000, maxBytes: 1024 * 1_048_576 });
    await stat(path.join(staging, "index.html")).catch(() => {
      throw new EngineError("failed", `The ${key} download has no index.html.`);
    });
    await rename(staging, destination).catch(async (cause: NodeJS.ErrnoException) => {
      // Another engine got there first (Windows reports EPERM when renaming a folder onto an existing one).
      const alreadyThere = cause.code === "EPERM" && (await stat(destination).then((found) => found.isDirectory(), () => false));
      if (cause.code !== "ENOTEMPTY" && cause.code !== "EEXIST" && !alreadyThere) throw cause;
    });
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
  }
  // Older downloads aren't used again.
  for (const other of await readdir(path.join(destination, "../../..")).catch(() => [] as string[])) if (other !== commit && /^[0-9a-f]{40}$/.test(other)) await rm(path.join(destination, "../../..", other), { recursive: true, force: true });
  return destination;
}

/** Copies files from `fromDir` into `toDir` exclusively, recording each written file path relative to `root`. */
async function copyTreeExclusive(fromDir: string, toDir: string, relPrefix: string, written?: string[]): Promise<void> {
  await mkdir(toDir, { recursive: true });
  for (const name of (await readdir(fromDir)).sort()) {
    const src = path.join(fromDir, name);
    const dst = path.join(toDir, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const info = await lstat(src);
    if (info.isDirectory()) {
      await copyTreeExclusive(src, dst, rel, written);
    } else if (info.isFile()) {
      await copyFile(src, dst, fsConstants.COPYFILE_EXCL);
      written?.push(rel);
    }
  }
}

/** Copies the example into the empty folder `root`; a built game's output goes into its build folder (defaulting to dist/). */
export async function copyExample(home: string, base: string, example: Example, root: string, progress: (message: string) => void, fetcher?: typeof fetch, written?: string[]): Promise<void> {
  const files = await exampleFolder(home, base, example.id, "files", progress, fetcher);
  const built = example.build ? await exampleFolder(home, base, example.id, "play", progress, fetcher) : undefined;
  if (!isExamplesUrl(base)) {
    await startFrom(files, root, progress, home, undefined, { written });
    if (built && !samePath(built, files)) {
      const relOut = path.relative(files, built);
      const targetRel = relOut && !relOut.startsWith("..") && !path.isAbsolute(relOut) ? relOut.split(path.sep).join("/") : "dist";
      await copyTreeExclusive(built, path.join(root, ...targetRel.split("/")), targetRel, written);
    }
    return;
  }
  await copyTreeExclusive(files, root, "", written);
  if (built) {
    await copyTreeExclusive(built, path.join(root, "dist"), "dist", written);
  }
}

/**
 * Marks a started example's build as no older than anything written into the project, so it plays as it is. The
 * newest file's time, not the clock's: the file system's can be a millisecond ahead of Date.now().
 */
export async function settleExample(example: Example, root: string): Promise<void> {
  if (!example.build) return;
  const target = (await builtFolder(root))?.folder ?? path.join(root, "dist");
  const { files } = await projectFiles(root, Infinity);
  const newest = new Date(files.reduce((latest, file) => Math.max(latest, Date.parse(file.modifiedAt)), Date.now()));
  await utimes(path.join(target, "index.html"), newest, newest).catch(() => {});
}
