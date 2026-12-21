// Serving a project's files over HTTP: the preview server and GET /v1/files.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, realpath, stat, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isWithinPath } from "./relative.ts";
import { heldOpen, isTransientFsCode } from "./stored.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

export const fileContentType = (file: string) => TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";

/** Runs `work` across `items` with at most `limit` in flight, preserving input order. */
export async function mapConcurrent<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const cap = Math.max(1, Math.floor(limit));
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(cap, items.length) }, worker));
  return results;
}

/** Streams `file` and returns its lowercase hex SHA-256 digest. */
export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

/** Whether `file` is a non-scriptable audio, image, or video type safe to serve inline from a checkpoint. */
export function isSafeMedia(file: string): boolean {
  const type = TYPES[path.extname(file).toLowerCase()];
  return Boolean(type && (type.startsWith("audio/") || type.startsWith("video/") || (type.startsWith("image/") && type !== "image/svg+xml")));
}

const OPEN_RETRIES = 15;
const OPEN_RETRY_MS = 30;
const CLIENT_DISCONNECT_CODES = new Set(["ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_DESTROYED", "ECONNRESET", "EPIPE", "ECONNABORTED"]);

/** Whether the client has already closed or aborted this HTTP exchange. */
export const responseGone = (response: ServerResponse, request?: IncomingMessage): boolean =>
  response.destroyed || response.writableEnded || Boolean(request?.destroyed);

/**
 * Whether an HTTP request/response error came from the client closing or aborting the connection
 * (browser navigation, cancelled media Range probes, closed tabs) rather than a server defect.
 */
export function isClientDisconnect(cause: unknown, request?: IncomingMessage, response?: ServerResponse): boolean {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? "";
  if (CLIENT_DISCONNECT_CODES.has(code)) return true;
  return cause instanceof Error && cause.message === "aborted" && Boolean(request?.destroyed || response?.destroyed);
}

/** Opens `file` for reading, retrying briefly while Windows holds a transient lock (AV scan, external writer). */
async function openForRead(file: string, request?: IncomingMessage, response?: ServerResponse): Promise<FileHandle | undefined> {
  for (let tries = 0; ; tries++) {
    if (response && responseGone(response, request)) return undefined;
    try {
      return await open(file, "r");
    } catch (cause) {
      if (tries >= OPEN_RETRIES || !heldOpen(cause)) throw cause;
      await delay(OPEN_RETRY_MS);
    }
  }
}

/** Streams `file` over HTTP, honoring a single byte `Range` request (needed by WebKit audio/video playback). */
export async function streamFile(
  file: string,
  size: number,
  contentType: string,
  response: ServerResponse,
  request?: IncomingMessage,
  headers?: Record<string, string>,
): Promise<void> {
  if (responseGone(response, request)) return;
  const baseHeaders: Record<string, string | number> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    ...headers,
  };
  if (request?.method === "HEAD") {
    response.writeHead(200, { ...baseHeaders, "content-length": size });
    response.end();
    return;
  }
  const range = typeof request?.headers.range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(request.headers.range.trim()) : null;
  let rangeBounds: { start: number; end: number } | undefined;
  if (range && size > 0 && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= size) {
      response.writeHead(416, { "content-range": `bytes */${size}`, "cache-control": "no-store" });
      response.end();
      return;
    }
    rangeBounds = { start, end };
  }
  let handle: FileHandle | undefined;
  try {
    handle = await openForRead(file, request, response);
  } catch (cause) {
    if (responseGone(response, request)) return;
    const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? "";
    if (code === "ENOENT") {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end("Not found");
      return;
    }
    if (isTransientFsCode(cause)) {
      response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "retry-after": "1" });
      response.end("File is temporarily in use by another program.");
      return;
    }
    throw cause;
  }
  if (!handle) return;
  let handedOff = false;
  try {
    if (responseGone(response, request)) return;
    if (rangeBounds) {
      response.writeHead(206, {
        ...baseHeaders,
        "content-range": `bytes ${rangeBounds.start}-${rangeBounds.end}/${size}`,
        "content-length": rangeBounds.end - rangeBounds.start + 1,
      });
    } else {
      response.writeHead(200, { ...baseHeaders, "content-length": size });
    }
    const stream = handle.createReadStream(rangeBounds ? { start: rangeBounds.start, end: rangeBounds.end, autoClose: true } : { autoClose: true });
    handedOff = true;
    await pipeline(stream, response);
  } catch (cause) {
    if (!isClientDisconnect(cause, request, response)) throw cause;
  } finally {
    if (!handedOff) await handle.close().catch(() => {});
  }
}

/** RFC 9110 weak comparison for `If-None-Match` against `etag`. */
function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const strong = etag.startsWith("W/") ? etag.slice(2) : etag;
  return raw.split(",").some((part) => {
    const token = part.trim();
    return token === "*" || token === etag || token === strong || (token.startsWith("W/") && token.slice(2) === strong);
  });
}

/**
 * Serves the file at `url` (a path, maybe with a query) from inside `root`, never outside it, even through symlinks.
 * `chatPictures`: also the pictures people sent in chats (for the engine's own pages, not previews). `inject`: HTML
 * put at the start of each page's head (the preview's own script). `manifest`: serves each manifest.json as it returns
 * (the preview's game service), or as it is when it returns undefined. `cacheable`: send `ETag` and honor
 * `If-None-Match` (`304`) / matching `?v=` (`immutable`); leave off for live game previews. `headers`: more headers for
 * every file served.
 */
export async function serveFile(
  root: string,
  url: string,
  response: ServerResponse,
  options: { chatPictures?: boolean; cacheable?: boolean; inject?: string; manifest?: (text: string) => Promise<string | undefined>; headers?: Record<string, string>; request?: IncomingMessage } = {},
): Promise<void> {
  const headOnly = options.request?.method === "HEAD";
  const fail = (status: number, message: string) => {
    const body = Buffer.from(message);
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": body.length, "cache-control": "no-store" });
    response.end(headOnly ? undefined : body);
  };
  let parsed: URL;
  let pathname: string;
  try {
    parsed = new URL(url, "http://preview");
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return fail(400, "Bad path");
  }
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  let file = path.join(realRoot, pathname);
  // Only files inside the project, even through symlinks.
  if (!isWithinPath(realRoot, file)) return fail(404, "Not found");
  let info = await stat(file).catch(() => undefined);
  let redirectDirectory = false;
  if (info?.isDirectory()) {
    redirectDirectory = parsed.pathname !== "/" && !parsed.pathname.endsWith("/");
    file = path.join(file, "index.html");
    info = await stat(file).catch(() => undefined);
  }
  if (!info?.isFile()) return fail(404, "Not found");
  const real = await realpath(file).catch(() => "");
  if (!isWithinPath(realRoot, real)) return fail(404, "Not found");
  // Chats can hold anything a person pasted; frontends read them through the chat entries. Only their pictures are
  // served: a page sent as a file would run as the engine's own. Told by where the file really is, in any case, as a
  // case-insensitive disk reads .OHMYGAME/CHATS as the same folder.
  const parts = path.relative(realRoot, real).toLowerCase().split(path.sep);
  const picture = options.chatPictures && parts.length === 5 && parts[3] === "files" && /\.(png|jpe?g|webp|gif)$/.test(real.toLowerCase());
  if (parts.slice(0, 2).join("/") === ".ohmygame/chats" && !picture) return fail(404, "Not found");
  // Subfolder pages without a trailing slash break relative asset URLs (e.g. `src="main.js"` resolves in the parent).
  // Redirect after confirming the directory's index.html exists and stays inside root, and only when serving that URL directly.
  if (redirectDirectory && (!options.request?.url || options.request.url === url)) {
    const location = `/${parsed.pathname.replace(/^\/+/, "")}/${parsed.search}`;
    response.writeHead(301, {
      ...options.headers,
      location,
      "content-length": 0,
      "cache-control": "no-store",
    });
    response.end();
    return;
  }
  const extraHeaders = options.headers
    ? Object.fromEntries(Object.entries(options.headers).map(([key, value]) => [key.toLowerCase(), value]))
    : undefined;
  if (options.inject && /\.html?$/i.test(file)) {
    const page = await readFile(file, "utf8").catch(() => undefined);
    if (page === undefined) return fail(404, "Not found");
    const head = /<head\b[^>]*>/i.exec(page);
    const at = head ? head.index + head[0].length : (/<!doctype[^>]*>/i.exec(page)?.[0].length ?? 0);
    const body = Buffer.from(page.slice(0, at) + options.inject + page.slice(at));
    response.writeHead(200, { ...extraHeaders, "content-type": TYPES[".html"]!, "content-length": body.length, "cache-control": "no-store" });
    response.end(headOnly ? undefined : body);
    return;
  }
  if (options.manifest && path.basename(file) === "manifest.json") {
    const text = await readFile(file, "utf8").catch(() => undefined);
    const changed = text === undefined ? undefined : await options.manifest(text).catch(() => undefined);
    if (changed !== undefined) {
      const body = Buffer.from(changed);
      response.writeHead(200, { ...extraHeaders, "content-type": TYPES[".json"]!, "content-length": body.length, "cache-control": "no-store" });
      response.end(headOnly ? undefined : body);
      return;
    }
  }
  if (options.cacheable) {
    const mtime = Math.trunc(info.mtimeMs);
    const version = `${mtime}-${info.size}`;
    const etag = `W/"${info.size}-${mtime}"`;
    const cacheControl = parsed.searchParams.get("v") === version ? "private, max-age=31536000, immutable" : "private, no-cache";
    const cachingHeaders = { ...options.headers, etag, "cache-control": cacheControl };
    if (etagMatches(options.request?.headers["if-none-match"], etag)) {
      response.writeHead(304, cachingHeaders);
      response.end();
      return;
    }
    await streamFile(file, info.size, fileContentType(file), response, options.request, cachingHeaders);
    return;
  }
  await streamFile(file, info.size, fileContentType(file), response, options.request, options.headers);
}
