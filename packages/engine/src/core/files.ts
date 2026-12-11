// Serving a project's files over HTTP: the preview server and GET /v1/files.
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";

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
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

export const fileContentType = (file: string) => TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";

/** Whether `file` is a non-scriptable audio, image, or video type safe to serve inline from a checkpoint. */
export function isSafeMedia(file: string): boolean {
  const type = TYPES[path.extname(file).toLowerCase()];
  return Boolean(type && (type.startsWith("audio/") || type.startsWith("video/") || (type.startsWith("image/") && type !== "image/svg+xml")));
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
  const baseHeaders: Record<string, string | number> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    ...headers,
  };
  const range = typeof request?.headers.range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(request.headers.range.trim()) : null;
  if (range && size > 0 && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= size) {
      response.writeHead(416, { "content-range": `bytes */${size}`, "cache-control": "no-store" });
      response.end();
      return;
    }
    response.writeHead(206, {
      ...baseHeaders,
      "content-range": `bytes ${start}-${end}/${size}`,
      "content-length": end - start + 1,
    });
    await pipeline(createReadStream(file, { start, end }), response);
    return;
  }
  response.writeHead(200, { ...baseHeaders, "content-length": size });
  await pipeline(createReadStream(file), response);
}

/**
 * Serves the file at `url` (a path, maybe with a query) from inside `root`, never outside it, even through symlinks.
 * `chatPictures`: also the pictures people sent in chats (for the engine's own pages, not previews). `inject`: HTML
 * put at the start of each page's head (the preview's own script). `manifest`: serves each manifest.json as it returns
 * (the preview's game service), or as it is when it returns undefined. `headers`: more headers for every file served.
 */
export async function serveFile(
  root: string,
  url: string,
  response: ServerResponse,
  options: { chatPictures?: boolean; inject?: string; manifest?: (text: string) => Promise<string | undefined>; headers?: Record<string, string>; request?: IncomingMessage; etag?: boolean } = {},
): Promise<void> {
  const fail = (status: number, message: string) => {
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    response.end(message);
  };
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(url, "http://preview").pathname);
  } catch {
    return fail(400, "Bad path");
  }
  let file = path.join(root, pathname);
  // Only files inside the project, even through symlinks.
  const inside = (candidate: string) => candidate === root || candidate.startsWith(`${root}${path.sep}`);
  if (!inside(file)) return fail(404, "Not found");
  let info = await stat(file).catch(() => undefined);
  if (info?.isDirectory()) {
    file = path.join(file, "index.html");
    info = await stat(file).catch(() => undefined);
  }
  if (!info?.isFile()) return fail(404, "Not found");
  const real = await realpath(file).catch(() => "");
  if (!inside(real)) return fail(404, "Not found");
  // Chats can hold anything a person pasted; frontends read them through the chat entries. Only their pictures are
  // served: a page sent as a file would run as the engine's own. Told by where the file really is, in any case, as a
  // case-insensitive disk reads .OHMYGAME/CHATS as the same folder.
  const parts = path.relative(root, real).toLowerCase().split(path.sep);
  const picture = options.chatPictures && parts.length === 5 && parts[3] === "files" && /\.(png|jpe?g|webp|gif)$/.test(real.toLowerCase());
  if (parts.slice(0, 2).join("/") === ".ohmygame/chats" && !picture) return fail(404, "Not found");
  if (options.inject && /\.html?$/i.test(file)) {
    const page = await readFile(file, "utf8").catch(() => undefined);
    if (page === undefined) return fail(404, "Not found");
    const head = /<head\b[^>]*>/i.exec(page);
    const at = head ? head.index + head[0].length : (/<!doctype[^>]*>/i.exec(page)?.[0].length ?? 0);
    const body = Buffer.from(page.slice(0, at) + options.inject + page.slice(at));
    response.writeHead(200, { "content-type": TYPES[".html"]!, "content-length": body.length, "cache-control": "no-store" });
    response.end(body);
    return;
  }
  if (options.manifest && path.basename(file) === "manifest.json") {
    const text = await readFile(file, "utf8").catch(() => undefined);
    const changed = text === undefined ? undefined : await options.manifest(text).catch(() => undefined);
    if (changed !== undefined) {
      const body = Buffer.from(changed);
      response.writeHead(200, { "content-type": TYPES[".json"]!, "content-length": body.length, "cache-control": "no-store" });
      response.end(body);
      return;
    }
  }
  let headers = options.headers;
  if (options.etag) {
    const tag = `W/"${info.size}-${Math.trunc(info.mtimeMs)}"`;
    headers = { ...headers, etag: tag, "cache-control": "private, no-cache" };
    const match = options.request?.headers["if-none-match"];
    if (typeof match === "string" && match.split(",").some((item) => { const trimmed = item.trim(); return trimmed === tag || trimmed === "*"; })) {
      response.writeHead(304, headers);
      response.end();
      return;
    }
  }
  await streamFile(file, info.size, fileContentType(file), response, options.request, headers);
}
