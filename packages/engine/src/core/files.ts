// Serving a project's files over HTTP: the preview server and GET /v1/files.
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";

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
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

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
  options: { chatPictures?: boolean; inject?: string; manifest?: (text: string) => Promise<string | undefined>; headers?: Record<string, string> } = {},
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
  response.writeHead(200, {
    "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    "content-length": info.size,
    "cache-control": "no-store",
    ...options.headers,
  });
  createReadStream(file).pipe(response);
}
