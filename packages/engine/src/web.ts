// The web UI: the engine serves the built app (apps/web/dist) on its own
// address, and a browser signs in with a one-time code from `omg open`, traded
// for a cookie. See docs/design.zh-CN.md.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import path from "node:path";
import { WEB_HEADER } from "@omg/protocol";
import { Type } from "typebox";
import { defineEntry, type Entry } from "./entry.ts";

export const SESSION_COOKIE = "omg_session";
const CODE_TTL_MS = 2 * 60_000;

const WEB_FILE = "web.json";
/** A browser session lasts this long from when `omg open` signed it in. */
const SESSION_DAYS = 30;
const SESSIONS_KEPT = 50;

interface SessionRecord {
  /** SHA-256 of the cookie's value. */
  hash: string;
  createdAt: string;
}

const hashOf = (session: string) => createHash("sha256").update(session).digest("hex");

/**
 * One-time codes, which end with the engine, and the browser sessions they became. Sessions and the engine's port
 * are kept in <home>/web.json (only the cookies' SHA-256, owner only), as paired devices are, so a page left open
 * finds the engine again after it restarts. Without a home (tests), they end with the engine.
 */
export class WebAccess {
  readonly #codes = new Map<string, number>();
  readonly #file: string | undefined;
  #sessions: SessionRecord[] = [];
  /** The port the engine last listened on. */
  port: number | undefined;
  /** There, but not a version this engine reads: never written over. */
  readonly #unreadable: boolean = false;

  constructor(home?: string) {
    if (!home) return;
    this.#file = path.join(home, WEB_FILE);
    let text: string | undefined;
    try {
      text = readFileSync(this.#file, "utf8");
    } catch {
      return;
    }
    try {
      const document = JSON.parse(text) as { version?: number; port?: number; sessions?: SessionRecord[] };
      if (document.version !== 1 || !Array.isArray(document.sessions)) throw new Error("unknown version");
      this.#sessions = document.sessions.filter((each) => typeof each.hash === "string" && typeof each.createdAt === "string");
      if (Number.isInteger(document.port)) this.port = document.port;
    } catch {
      this.#unreadable = true;
    }
  }

  /** Remembers the port the engine listens on, for its next start. */
  listening(port: number): void {
    if (this.port === port) return;
    this.port = port;
    this.#save();
  }

  #current(): SessionRecord[] {
    const cutoff = Date.now() - SESSION_DAYS * 24 * 60 * 60_000;
    return this.#sessions.filter((each) => Date.parse(each.createdAt) > cutoff);
  }

  #save(): void {
    if (!this.#file || this.#unreadable) return;
    try {
      mkdirSync(path.dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({ version: 1, ...(this.port ? { port: this.port } : {}), sessions: this.#sessions }, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.#file);
    } catch {
      // Not kept: the session still works until the engine stops.
    }
  }

  newCode(): string {
    const code = randomBytes(24).toString("base64url");
    this.#codes.set(code, Date.now() + CODE_TTL_MS);
    return code;
  }

  /** A new session for a valid, unused code. */
  redeem(code: string): string | undefined {
    const expires = this.#codes.get(code);
    this.#codes.delete(code);
    if (!expires || expires < Date.now()) return undefined;
    const session = randomBytes(32).toString("base64url");
    this.#sessions = [...this.#current(), { hash: hashOf(session), createdAt: new Date().toISOString() }].slice(-SESSIONS_KEPT);
    this.#save();
    return session;
  }

  /** Whether the request carries a session cookie this engine gave out, from a page this engine served. */
  allows(request: IncomingMessage): boolean {
    const session = readCookie(request, SESSION_COOKIE);
    if (!session || !browserMayAsk(request)) return false;
    const hash = hashOf(session);
    return this.#current().some((each) => each.hash === hash);
  }
}

/** The rules for a browser signed in by cookie, beyond the cookie itself. */
export function browserMayAsk(request: IncomingMessage): boolean {
  // Same-origin only: an Origin, when sent, must be the address the page came from.
  const origin = request.headers.origin;
  if (origin && origin !== `http://${request.headers.host}`) return false;
  // Changes need the header: a cross-site page can't send it without a CORS preflight the engine never approves.
  // Reads may come from <img>, which can't send it.
  return request.method === "GET" || request.headers[WEB_HEADER] === "1";
}

export function readCookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

export function sessionCookie(session: string): string {
  return `${SESSION_COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/`;
}

/** The built web UI: OMG_WEB_DIR, else web/ beside the bundled engine, else apps/web/dist in this checkout. */
export function webDirectory(): string | undefined {
  const folders = process.env.OMG_WEB_DIR ? [process.env.OMG_WEB_DIR] : [path.join(import.meta.dirname, "web"), path.resolve(import.meta.dirname, "../../../apps/web/dist")];
  return folders.find((folder) => existsSync(path.join(folder, "index.html")));
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

const COMPRESSIBLE = new Set([".js", ".css", ".html", ".svg", ".json"]);
/** Compressed app files by path, encoding and modification time: built once, the app doesn't change while it runs. */
const compressed = new Map<string, Promise<Buffer>>();
const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

async function compressedFile(file: string, modified: number, encoding: "br" | "gzip"): Promise<Buffer> {
  const key = `${encoding} ${modified} ${file}`;
  let body = compressed.get(key);
  if (!body) {
    body = readFile(file).then((data) => (encoding === "br" ? brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }) : gzipped(data, { level: 6 })));
    compressed.set(key, body);
  }
  return body;
}

/** A file of the app, or its index.html for the app's own routes. Compressed when the browser takes it: phones load it over Wi-Fi. */
export async function serveApp(folder: string | undefined, pathname: string, response: ServerResponse, acceptEncoding = ""): Promise<void> {
  if (!folder) {
    response.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    response.end("The web UI is not built. Run `bun run --cwd apps/web build` in the OhMyGame Next checkout.");
    return;
  }
  let file = path.join(folder, decodeURIComponent(pathname));
  if (!file.startsWith(`${folder}${path.sep}`)) file = path.join(folder, "index.html");
  const info = await stat(file).catch(() => undefined);
  // Hashed assets are named by their content; everything else is checked every time.
  const asset = info?.isFile() && pathname.startsWith("/assets/");
  if (!info?.isFile()) file = path.join(folder, "index.html");
  const encoding = !COMPRESSIBLE.has(path.extname(file)) ? undefined : /\bbr\b/.test(acceptEncoding) ? "br" : /\bgzip\b/.test(acceptEncoding) ? "gzip" : undefined;
  const headers = {
    "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "cache-control": asset ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    vary: "accept-encoding",
  };
  if (encoding) {
    const body = await compressedFile(file, (await stat(file)).mtimeMs, encoding);
    response.writeHead(200, { ...headers, "content-encoding": encoding, "content-length": body.length });
    response.end(body);
    return;
  }
  response.writeHead(200, headers);
  createReadStream(file).pipe(response);
}

/** Opens `url` in the person's browser, best effort. */
export function openBrowser(url: string): boolean {
  const [command, ...args] =
    process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  try {
    spawn(command!, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    return true;
  } catch {
    return false;
  }
}

export function webEntries(access: WebAccess, engineUrl: () => string): Entry[] {
  return [
    defineEntry({
      name: "web_open",
      command: ["open"],
      summary: "Open OhMyGame in the browser",
      description: "Opens the web UI, signed in. The address works once, within two minutes; run it again for a new one. With --no-browser it is only printed, to open elsewhere on this computer.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        browser: Type.Boolean({ default: true, description: "Open the browser; --no-browser only prints the address" }),
      }),
      async run(input) {
        const url = `${engineUrl()}/login#${access.newCode()}`;
        const opened = input.browser && process.env.OMG_NO_BROWSER !== "1" && openBrowser(url);
        return { text: opened ? `Opened ${engineUrl()} in the browser.` : url, data: { url, opened } };
      },
    }),
  ];
}
