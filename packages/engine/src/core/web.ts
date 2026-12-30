// The web UI: the engine serves the built app (apps/web/dist) on its own
// address, and a browser signs in with a one-time code from `omg open`, traded
// for a cookie.
import { isInsidePath, isWithinPath, userHome } from "./relative.ts";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import path from "node:path";
import { WEB_HEADER } from "@omg/protocol";
import { isLockedFsError, readFileForServe, responseGone, statForServe, streamFile } from "./files.ts";
import { envValue, onPath, runnable, spawnProgram } from "./process.ts";
import { readStored, writeStored } from "./stored.ts";
import { Type } from "typebox";
import { defineEntry, type CallContext, type Entry } from "./entry.ts";

export const SESSION_COOKIE = "omg_session";
/** One-time loopback login codes stay usable long enough for manual `--no-browser` / SSH / dev opens. */
const CODE_TTL_MS = 15 * 60_000;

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

function canonicalHome(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  let resolved = current;
  for (;;) {
    try {
      const base = realpathSync(current);
      resolved = tail.length ? path.join(base, ...tail.reverse()) : base;
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Cookie name scoped to an engine home so multiple OMG_HOME instances on the same host (such as
 * `~/.ohmygame`, `~/.ohmygame-dev`, and temp test homes) never overwrite each other's cookies.
 * The default `~/.ohmygame` home keeps the unsuffixed name; non-default homes under `os.tmpdir()`
 * omit `Max-Age` so manual trials don't leave 30-day cookies behind.
 */
export function homeCookie(base: string, home?: string): { name: string; temporary: boolean } {
  if (!home) return { name: base, temporary: false };
  const actual = canonicalHome(home);
  const usual = canonicalHome(path.join(userHome(), ".ohmygame"));
  if (actual === usual) return { name: base, temporary: false };
  return { name: `${base}_${hashOf(actual).slice(0, 8)}`, temporary: isWithinPath(canonicalHome(os.tmpdir()), actual) };
}

export function formatCookie(name: string, value: string, maxAgeSeconds?: number): string {
  const expiry = maxAgeSeconds === undefined ? "" : `; Max-Age=${maxAgeSeconds}`;
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=/${expiry}`;
}

/**
 * One-time codes, which end with the engine, and the browser sessions they became. Sessions and the engine's port
 * are kept in <home>/web.json (only the cookies' SHA-256, owner only), as paired devices are, so a page left open
 * finds the engine again after it restarts. Without a home (tests), they end with the engine.
 */
export class WebAccess {
  readonly #codes = new Map<string, { expires: number; ephemeral?: boolean }>();
  readonly #ephemeral = new Map<string, number>();
  readonly #file: string | undefined;
  readonly cookieName: string;
  readonly #temporary: boolean;
  #sessions: SessionRecord[] = [];
  /** The port the engine last listened on. */
  port: number | undefined;
  /** There, but not a version this engine reads: never written over. */
  readonly #unreadable: boolean = false;

  constructor(home?: string) {
    const cookie = homeCookie(SESSION_COOKIE, home);
    this.cookieName = cookie.name;
    this.#temporary = cookie.temporary;
    if (!home) return;
    this.#file = path.join(home, WEB_FILE);
    const stored = readStored(this.#file, undefined as { port?: number; sessions: SessionRecord[] } | undefined, (document) =>
      document.version === 1 && Array.isArray(document.sessions) ? (document as { port?: number; sessions: SessionRecord[] }) : undefined);
    this.#unreadable = Boolean(stored.unreadable);
    this.#sessions = (stored.value?.sessions ?? []).filter((each) => typeof each.hash === "string" && typeof each.createdAt === "string");
    if (Number.isInteger(stored.value?.port)) this.port = stored.value!.port;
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
      writeStored(this.#file, { version: 1, ...(this.port ? { port: this.port } : {}), sessions: this.#sessions }, 0o600);
    } catch {
      // Not kept: the session still works until the engine stops.
    }
  }

  newCode(options: { ephemeral?: boolean } = {}): string {
    const now = Date.now();
    for (const [known, entry] of this.#codes) if (entry.expires < now) this.#codes.delete(known);
    const code = randomBytes(24).toString("base64url");
    this.#codes.set(code, { expires: now + CODE_TTL_MS, ...(options.ephemeral ? { ephemeral: true } : {}) });
    return code;
  }

  /** A new session for a valid, unused code. Ephemeral codes stay in memory and never evict saved browser sessions. */
  redeem(code: string): string | undefined {
    const entry = this.#codes.get(code);
    this.#codes.delete(code);
    const now = Date.now();
    if (!entry || entry.expires < now) return undefined;
    const session = randomBytes(32).toString("base64url");
    if (entry.ephemeral) {
      for (const [hash, expires] of this.#ephemeral) if (expires < now) this.#ephemeral.delete(hash);
      this.#ephemeral.set(hashOf(session), now + 10 * 60_000);
      return session;
    }
    this.#sessions = [...this.#current(), { hash: hashOf(session), createdAt: new Date().toISOString() }].slice(-SESSIONS_KEPT);
    this.#save();
    return session;
  }

  /** Formats this home's Set-Cookie header for a redeemed session. */
  cookie(session: string): string {
    return formatCookie(this.cookieName, session, this.#temporary ? undefined : SESSION_DAYS * 86_400);
  }

  /** Whether the request carries a session cookie this engine gave out, from a page this engine served. */
  allows(request: IncomingMessage): boolean {
    const session = readCookie(request, this.cookieName);
    if (!session || !browserMayAsk(request)) return false;
    const hash = hashOf(session);
    const ephemeralUntil = this.#ephemeral.get(hash);
    if (ephemeralUntil !== undefined) {
      if (ephemeralUntil >= Date.now()) return true;
      this.#ephemeral.delete(hash);
    }
    return this.#current().some((each) => each.hash === hash);
  }
}

/** Whether an Origin header, when present, matches this request's Host (case-insensitive). */
export function sameOriginHeader(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  const host = request.headers.host;
  return Boolean(host && origin.toLowerCase() === `http://${host.toLowerCase()}`);
}

/** The rules for a browser signed in by cookie, beyond the cookie itself. */
export function browserMayAsk(request: IncomingMessage): boolean {
  // Same-origin only: an Origin, when sent, must be the address the page came from.
  if (!sameOriginHeader(request)) return false;
  // Changes need the header: a cross-site page can't send it without a CORS preflight the engine never approves.
  // Reads may come from <img> or <video> / HEAD probes, which can't send custom headers.
  return request.method === "GET" || request.method === "HEAD" || request.headers[WEB_HEADER] === "1";
}

export function readCookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/** The built web UI: OMG_WEB_DIR, else web/ beside the bundled engine, else apps/web/dist in this checkout. */
export function webDirectory(): string | undefined {
  const folders = process.env.OMG_WEB_DIR ? [process.env.OMG_WEB_DIR] : [path.join(import.meta.dirname, "web"), path.resolve(import.meta.dirname, "../../../../apps/web/dist")];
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
    // Drop stale cached versions of the same file/encoding after an app rebuild.
    for (const existing of compressed.keys()) {
      if (existing.startsWith(`${encoding} `) && existing.endsWith(` ${file}`)) compressed.delete(existing);
    }
    body = readFileForServe(file)
      .then((data) => {
        if (!data) throw Object.assign(new Error("File read aborted"), { code: "ENOENT" });
        return encoding === "br" ? brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }) : gzipped(data, { level: 6 });
      })
      .catch((cause: unknown) => {
        if (compressed.get(key) === body) compressed.delete(key);
        throw cause;
      });
    compressed.set(key, body);
  }
  return body;
}

/** A file of the app, or its index.html for the app's own routes. Compressed when the browser takes it: phones load it over Wi-Fi. */
export async function serveApp(
  folder: string | undefined,
  pathname: string,
  response: ServerResponse,
  acceptEncoding = "",
  request?: IncomingMessage,
  options?: { packaged?: boolean },
): Promise<void> {
  const sendText = (status: number, text: string, extra?: Record<string, string>) => {
    if (responseGone(response, request)) return;
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra });
    response.end(text);
  };
  if (!folder) {
    const message = options?.packaged
      ? "The web UI is still updating or missing. Wait a moment and reload, or reinstall OhMyGame."
      : "The web UI is not built. Run `bun run --cwd apps/web build` in the OhMyGame checkout.";
    return sendText(503, message, { "retry-after": "1" });
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendText(400, "Bad path");
  }
  if (decoded.includes("\0")) return sendText(400, "Bad path");
  let file = path.join(folder, decoded);
  const inside = isInsidePath(folder, file);
  if (!inside) file = path.join(folder, "index.html");
  const rel = path.relative(folder, file).split(path.sep).join("/");
  const isAssetPath = inside && (rel === "assets" || rel.startsWith("assets/"));
  let info = await statForServe(file, request, response, { rethrowUnknown: true });
  if (info === "gone") return;
  if (info === "busy") return sendText(503, "The web UI is temporarily unavailable.", { "retry-after": "1" });
  // Hashed assets are named by their content; everything else is checked every time.
  const asset = Boolean(info !== "missing" && info.isFile() && isAssetPath);
  if (info === "missing" || !info.isFile()) {
    if (isAssetPath) return sendText(404, "Not found");
    file = path.join(folder, "index.html");
    info = await statForServe(file, request, response, { rethrowUnknown: true });
    if (info === "gone") return;
    if (info === "busy" || info === "missing" || !info.isFile()) return sendText(503, "The web UI is temporarily unavailable.", { "retry-after": "1" });
  }
  const encoding = !COMPRESSIBLE.has(path.extname(file)) ? undefined : /\bbr\b/.test(acceptEncoding) ? "br" : /\bgzip\b/.test(acceptEncoding) ? "gzip" : undefined;
  const headers = {
    "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "cache-control": asset ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    vary: "accept-encoding",
  };
  if (encoding) {
    try {
      const body = await compressedFile(file, info.mtimeMs, encoding);
      if (responseGone(response, request)) return;
      response.writeHead(200, { ...headers, "content-encoding": encoding, "content-length": body.length });
      response.end(body);
    } catch (cause) {
      if (responseGone(response, request)) return;
      const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? "";
      if (code === "ENOENT") {
        return asset ? sendText(404, "Not found") : sendText(503, "The web UI is temporarily unavailable.", { "retry-after": "1" });
      }
      if (isLockedFsError(cause)) return sendText(503, "The web UI is temporarily unavailable.", { "retry-after": "1" });
      throw cause;
    }
    return;
  }
  await streamFile(file, info.size, headers["content-type"], response, request, headers, asset ? undefined : { missingStatus: 503 });
}

const LINUX_CHROMIUM_BINARIES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "brave-browser",
  "brave-browser-stable",
  "brave",
  "microsoft-edge",
  "microsoft-edge-stable",
] as const;

/** Whether `file` points to a headless Chromium shell (Playwright, Debian, or legacy) rather than a GUI browser. */
export function isHeadlessBrowser(file: string): boolean {
  const normalized = file.replaceAll("\\", "/").toLowerCase();
  const base = path.posix.basename(normalized);
  return /^(?:chrom(?:e|ium)[-_])?headless[-_]shell(?:\.exe)?$/.test(base) || normalized.includes("/chromium_headless_shell-");
}

/** Standard system installation paths for GUI Chromium-based browsers on `platform`. */
export function installedChromiumPaths(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === "darwin") {
    const apps = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"];
    const home = env.HOME?.trim() || userHome();
    const roots = [...new Set(["/Applications", path.posix.join(home, "Applications")])];
    return roots.flatMap((root) => apps.map((app) => path.posix.join(root, `${app}.app/Contents/MacOS/${app}`)));
  }
  if (platform === "win32") {
    const roots = [
      ...new Set(
        [envValue(env, "PROGRAMFILES", platform), envValue(env, "PROGRAMFILES(X86)", platform), envValue(env, "LOCALAPPDATA", platform)].filter(Boolean) as string[],
      ),
    ];
    return roots.flatMap((root) => [
      path.win32.join(root, "Google/Chrome/Application/chrome.exe"),
      path.win32.join(root, "Microsoft/Edge/Application/msedge.exe"),
      path.win32.join(root, "BraveSoftware/Brave-Browser/Application/brave.exe"),
      path.win32.join(root, "Chromium/Application/chrome.exe"),
    ]);
  }
  return LINUX_CHROMIUM_BINARIES.flatMap((name) => (name === "chromium-browser" ? [`/usr/bin/${name}`, "/snap/bin/chromium"] : [`/usr/bin/${name}`]));
}

/**
 * Finds a runnable GUI Chromium-based browser for `omg open --app`.
 * Respects `OMG_BROWSER` on the running engine unless it points to a headless shell.
 */
export function findAppBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const configured = envValue(env, "OMG_BROWSER", platform)?.trim();
  if (configured && !isHeadlessBrowser(configured)) {
    const hasSeparator = configured.includes("/") || (platform === "win32" && configured.includes("\\"));
    if (hasSeparator || path.isAbsolute(configured)) {
      return runnable(configured, env, platform) ? configured : undefined;
    }
    return onPath(configured, env, { accept: (file) => !isHeadlessBrowser(file) && runnable(file, env, platform), platform });
  }
  if (platform !== "darwin" && platform !== "win32") {
    for (const name of LINUX_CHROMIUM_BINARIES) {
      const found = onPath(name, env, { accept: (file) => !isHeadlessBrowser(file) && runnable(file, env, platform), platform });
      if (found) return found;
    }
  }
  return installedChromiumPaths(platform, env).find((candidate) => !isHeadlessBrowser(candidate) && runnable(candidate, env, platform));
}

function validateHttpUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  return parsed.toString();
}

/** Opens `url` in the person's browser, best effort. Only `http:` and `https:` URLs are allowed. */
export function openBrowser(url: string): boolean {
  const target = validateHttpUrl(url);
  if (!target) return false;
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", target]
      : process.platform === "win32"
        ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", target]
        : ["xdg-open", target];
  try {
    spawn(command!, args, { stdio: "ignore", detached: true, ...(process.platform === "win32" ? { windowsHide: true } : {}) })
      .on("error", () => {})
      .unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens `url` in a standalone Chromium-based app window (`--app=<url>`), resolving once the browser process spawns.
 * Best effort: returns `false` when no runnable GUI Chromium browser is found or spawning fails.
 */
export async function openAppBrowser(
  url: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<boolean> {
  const target = validateHttpUrl(url);
  if (!target) return false;
  const browser = findAppBrowser(options.env, options.platform);
  if (!browser) return false;
  return new Promise((resolve) => {
    try {
      const child = spawnProgram(browser, [`--app=${target}`], {
        stdio: "ignore",
        detached: true,
        ...(options.env ? { env: options.env } : {}),
      });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Whether an entry may open the host OS browser for this call. */
export function mayOpenBrowser(context: Pick<CallContext, "lan" | "noBrowser">, browser = true): boolean {
  return Boolean(browser && !context.lan && !context.noBrowser && process.env.OMG_NO_BROWSER !== "1");
}

export function webEntries(access: WebAccess, engineUrl: () => string): Entry[] {
  return [
    defineEntry({
      name: "web_open",
      command: ["open"],
      agents: false,
      localOnly: true,
      summary: "Open OhMyGame in the browser",
      description: "Opens the web UI, signed in. The address works once, within two minutes; run it again for a new one. Pass --app to open in a standalone Chromium app window (falling back to the default browser). With --no-browser it is only printed, to open elsewhere on this computer.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        browser: Type.Boolean({ default: true, description: "Open the browser; --no-browser only prints the address" }),
        app: Type.Optional(Type.Boolean({ description: "Open in a standalone Chromium app window (falls back to the default browser)" })),
      }),
      async run(input, context) {
        const url = `${engineUrl()}/login#${access.newCode()}`;
        const allowed = mayOpenBrowser(context, input.browser);
        if (!input.app) {
          const opened = allowed && openBrowser(url);
          return { text: opened ? `Opened ${engineUrl()} in the browser.` : url, data: { url, opened } };
        }
        if (!allowed) return { text: url, data: { url, opened: false, app: false } };
        if (await openAppBrowser(url)) {
          return { text: `Opened ${engineUrl()} in an app window.`, data: { url, opened: true, app: true } };
        }
        const opened = openBrowser(url);
        return {
          text: opened ? `No Chromium-based browser found for --app; opened ${engineUrl()} in the browser.` : url,
          data: { url, opened, app: false },
        };
      },
    }),
  ];
}
