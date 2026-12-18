// Example games to start from (`omg examples`, `omg new --example`): finished games from WhiteTowerAI/ohmygame-examples,
// the ones OhMyGame offers. The catalog and covers ship with the engine; each game's files are downloaded when
// someone starts from it, from where OhMyGame publishes them (the examples.url setting): a manifest for the pinned
// commit gives each archive's SHA-256 and size, and the archive is named by its SHA-256. Downloads are checked,
// unpacked into <home>/examples/<commit>/, and kept for the next project.
//
// Games built with Vite (`build`) also have a "play" archive, their built game: it goes into the project's dist/, so
// the game plays at once, before anything is installed; the project's own build makes it again after a change.
import { createHash } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { EngineError } from "../core/errors.ts";
import { unzipFile } from "../core/zip.ts";
import { createArchiveTempDir } from "./archive.ts";
import { projectFiles } from "./contents.ts";
import { fetchWithRetry, netFetch, readResponseBytes, ResponseTooLargeError } from "../core/network.ts";

export const EXAMPLES = path.join(import.meta.dirname, "examples");
export const DEFAULT_EXAMPLES_URL = "https://updates.ohmygame.ai/desktop/examples-v1/";
const MAX_ARCHIVE_BYTES = 256 * 1_048_576;
const MAX_MANIFEST_BYTES = 64 * 1024;
const TIMEOUT_MS = 5 * 60_000;

export interface Example {
  id: string;
  name: string;
  description: string;
  /** Built with Vite: comes with its built game for dist/. */
  build?: boolean;
}

interface Catalog {
  source: { repository: string; commit: string };
  examples: Example[];
}

let loaded: Catalog | undefined;
export function exampleCatalog(): Catalog {
  try {
    loaded ??= JSON.parse(readFileSync(path.join(EXAMPLES, "catalog.json"), "utf8")) as Catalog;
  } catch {
    // An engine packaged without them has none.
    loaded = { source: { repository: "WhiteTowerAI/ohmygame-examples", commit: "" }, examples: [] };
  }
  return loaded;
}

export const coverOf = (id: string): string | undefined => (exampleCatalog().examples.some((example) => example.id === id) ? path.join(EXAMPLES, `${id}.webp`) : undefined);

const pending = new Map<string, Promise<string>>();

/** The example's files (or its built game), downloaded once into the engine's home and reused after. */
export function exampleFolder(home: string, base: string, id: string, kind: "files" | "play", progress: (message: string) => void, fetcher: typeof fetch = netFetch): Promise<string> {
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

/** Copies the example into the empty folder `root`; a Vite game's built game goes into dist/. */
export async function copyExample(home: string, base: string, example: Example, root: string, progress: (message: string) => void, fetcher?: typeof fetch): Promise<void> {
  const files = await exampleFolder(home, base, example.id, "files", progress, fetcher);
  const built = example.build ? await exampleFolder(home, base, example.id, "play", progress, fetcher) : undefined;
  await mkdir(root, { recursive: true });
  // Entry by entry: cp counts the folder itself, already there, as a clash.
  for (const entry of await readdir(files)) await cp(path.join(files, entry), path.join(root, entry), { recursive: true, errorOnExist: true, force: false });
  if (built) await cp(built, path.join(root, "dist"), { recursive: true });
}

/**
 * Marks a started example's build as no older than anything written into the project, so it plays as it is. The
 * newest file's time, not the clock's: the file system's can be a millisecond ahead of Date.now().
 */
export async function settleExample(example: Example, root: string): Promise<void> {
  if (!example.build) return;
  const { files } = await projectFiles(root, Infinity);
  const newest = new Date(files.reduce((latest, file) => Math.max(latest, Date.parse(file.modifiedAt)), Date.now()));
  await utimes(path.join(root, "dist", "index.html"), newest, newest).catch(() => {});
}
