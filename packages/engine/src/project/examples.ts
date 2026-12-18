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
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { unzip } from "../core/zip.ts";
import { buildGame, builtFolder } from "../share/pack.ts";
import { startFrom } from "./archive.ts";
import { projectFiles } from "./contents.ts";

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
}

interface Catalog {
  source: { repository: string; commit: string };
  examples: Example[];
}

interface LocalExample extends Example {
  folder: string;
  cover?: string;
}

function readLocalCheckout(source: string): { root: string; examples: LocalExample[] } {
  const expanded = source.replace(/^~(?=[\\/]|$)/, process.env.HOME || os.homedir());
  const root = path.resolve(expanded);
  const prefix = `${root}${path.sep}`;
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
    const { id, type, name, description, path: relPath, cover: relCover } = item;
    if (typeof id !== "string" || !id || (type !== undefined && type !== "web-game") || typeof name !== "string" || !name || typeof description !== "string" || typeof relPath !== "string" || !relPath) continue;
    const folder = path.resolve(root, relPath);
    if (!folder.startsWith(prefix) || !existsSync(folder)) continue;
    const build = existsSync(path.join(folder, "package.json"));
    const coverCandidate = typeof relCover === "string" && relCover ? path.resolve(root, relCover) : undefined;
    const cover = coverCandidate && coverCandidate.startsWith(prefix) && existsSync(coverCandidate) ? coverCandidate : undefined;
    examples.push({ id, name, description, ...(build ? { build: true } : {}), folder, ...(cover ? { cover } : {}) });
  }
  return { root, examples };
}

let loaded: Catalog | undefined;
export function exampleCatalog(source?: string): Catalog {
  if (source && !isExamplesUrl(source)) {
    const local = readLocalCheckout(source);
    return {
      source: { repository: local.root, commit: "local" },
      examples: local.examples.map(({ id, name, description, build }) => ({ id, name, description, ...(build ? { build } : {}) })),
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
    download = fetchExample(destination, base, commit, `${id}/${kind}`, progress, fetcher).finally(() => pending.delete(key));
    pending.set(key, download);
  }
  return download;
}

async function fetchExample(destination: string, base: string, commit: string, key: string, progress: (message: string) => void, fetcher: typeof fetch): Promise<string> {
  if (await stat(destination).then((found) => found.isDirectory(), () => false)) return destination;
  const folder = new URL(`${commit}/`, base.endsWith("/") ? base : `${base}/`);
  const offline = (cause: unknown) =>
    new EngineError("unavailable", `Couldn't download the example (${cause instanceof Error ? cause.message : String(cause)}). Examples are downloaded the first time they're used; check the connection and try again, or start from a template.`, { retryable: true });
  const get = async (url: URL, limit: number) => {
    const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((cause: unknown) => {
      throw offline(cause);
    });
    if (!response.ok) throw offline(new Error(`${url.href} answered ${response.status}`));
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > limit) throw offline(new Error(`${url.href} is larger than expected`));
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > limit) throw offline(new Error(`${url.href} is larger than expected`));
    return bytes;
  };
  progress("Reading the examples list");
  const manifest = JSON.parse((await get(new URL("manifest.json", folder), MAX_MANIFEST_BYTES)).toString("utf8")) as { version?: number; commit?: string; archives?: Record<string, { sha256?: string; bytes?: number }> };
  const record = manifest.archives?.[key];
  if (manifest.version !== 1 || manifest.commit !== commit || !record || !/^[0-9a-f]{64}$/.test(record.sha256 ?? "") || !Number.isSafeInteger(record.bytes) || record.bytes! <= 0 || record.bytes! > MAX_ARCHIVE_BYTES)
    throw new EngineError("failed", `The examples download has no valid ${key} for this version of OhMyGame.`);
  progress(`Downloading ${key.split("/")[0]} (${(record.bytes! / 1_048_576).toFixed(1)} MB)`);
  const archive = await get(new URL(`${record.sha256}.zip`, folder), record.bytes!);
  if (archive.length !== record.bytes || createHash("sha256").update(archive).digest("hex") !== record.sha256) throw new EngineError("failed", `The download of ${key} doesn't match its SHA-256; nothing was kept.`);
  const staging = `${destination}.partial-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    await unzip(archive, staging, { maxFiles: 20_000, maxBytes: 1024 * 1_048_576 });
    await stat(path.join(staging, "index.html")).catch(() => {
      throw new EngineError("failed", `The ${key} download has no index.html.`);
    });
    await rename(staging, destination).catch(async (cause: NodeJS.ErrnoException) => {
      // Another engine got there first.
      if (cause.code !== "ENOTEMPTY" && cause.code !== "EEXIST") throw cause;
    });
  } finally {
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
  if (!isExamplesUrl(base)) {
    await startFrom(files, root, progress);
    if (built) await cp(built, path.join(root, "dist"), { recursive: true });
    return;
  }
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
