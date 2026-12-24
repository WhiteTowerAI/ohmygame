// Shared headless Chrome session for the Browser panel and agents: persistent profile in <home>/browser, one tab
// per project, per-tab operation serialization, page versioning, dialog/error tracking, and JPEG screencast streaming.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { BrowserFileChooserState } from "@omg/protocol";
import type { BrowserContext, Download, FileChooser, Frame, Page } from "playwright-core";
import { EngineError } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { samePath } from "../core/relative.ts";
import { UPLOADS } from "../core/server.ts";
import { closeContext, launchProfile } from "../preview/browser.ts";

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
export const DPR = 2;
const IDLE_MS = 10 * 60_000;
const FPS = 20;
const QUALITY = 88;
const MAX_FRAME_WIDTH = 3840;
const MAX_FRAME_HEIGHT = 2160;
export const LOAD_MS = 8_000;
export const INPUT_MS = 5_000;
const SEARCH = "https://www.bing.com/search?q=";
const MAX_DIAGNOSTICS = 10;
const CHOOSER_TTL_MS = 5 * 60_000;
const STAGED_UPLOAD_TTL_MS = 30 * 60_000;
export const MAX_UPLOAD_FILES = 50;
export const MAX_DIRECTORY_UPLOAD_FILES = 500;
export const MAX_INLINE_PAYLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_UPLOAD_BYTES = 256 * 1024 * 1024;
const UPLOAD_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,10}$/i;

export interface BrowserUploadItem {
  /** Engine-staged path returned by `/v1/uploads` (strictly verified under `<home>/uploads`). */
  path: string;
  /** Original display filename to present to the website. */
  name: string;
  /** Optional relative path inside a selected directory (`webkitRelativePath`). */
  relativePath?: string;
  /** Optional MIME type reported by the browser file picker. */
  mimeType?: string;
}

export interface PendingFileChooser {
  id: string;
  pageId: string;
  page: Page;
  frame?: Frame;
  origin: string;
  multiple: boolean;
  directory: boolean;
  accept?: string;
  chooser: FileChooser;
  claimed: boolean;
  timer: NodeJS.Timeout;
}

interface StagedUploadBatch {
  dir: string;
  page: Page;
  timer: NodeJS.Timeout;
}

export interface NavigationInfo {
  requestedUrl: string;
  status: "committed" | "failed";
  httpStatus?: number;
  url: string;
  error?: string;
}

export interface Tab {
  /** The tab and the popups it opened, the newest shown. */
  pages: Page[];
  viewers: Set<ServerResponse>;
  /** The viewport CSS size currently active for this tab. */
  viewport: { width: number; height: number };
  /** True when an agent explicitly requested a viewport size in `browser_open`, so initial panel mount does not clobber it. */
  viewportPinned: boolean;
  frame?: Buffer;
  framePageId?: string;
  /** The page whose frames stream now, and changes to that, one at a time. */
  streamed?: Page;
  streaming: Promise<void>;
  /** Monotonic sequence for page identity (`p1`, `p2`, ...), incremented on every committed navigation or popup switch. */
  pageSeq: number;
  /** Monotonic sequence for async state broadcasts so older reads cannot overwrite newer navigations. */
  stateSeq: number;
  /** Sticky flag ensuring a `show: true` panel reveal survives a concurrent `load` state broadcast. */
  pendingShow: boolean;
  /** Outcome of the most recent explicit navigation (`browser_open`). */
  lastNav?: NavigationInfo;
  /** Recent auto-dismissed JS dialogs (`alert`/`confirm`/`prompt`) so pages never hang. */
  dialogs: string[];
  /** Recent page/console errors for concise diagnostics. */
  errors: string[];
  /** Active download waiter attached during a `browser_act` call, if any. */
  downloadWaiter?: {
    folder: string;
    captured: Promise<string | undefined>[];
  };
  /** Active file chooser waiting for the person to pick files in the Browser panel. */
  fileChooser?: PendingFileChooser;
  /** Latest chooser sequence accepted on this tab, guarding against out-of-order async metadata reads. */
  latestChooserSeq: number;
  /** Engine-owned staged upload directories kept alive for the current document lifetime. */
  stagedUploads: Set<StagedUploadBatch>;
  /** Last document URL (without hash) per page so same-document fragment updates do not purge staged uploads. */
  pageDocUrls: WeakMap<Page, string>;
}

export interface BrowserState {
  open: boolean;
  url?: string;
  title?: string;
  canGoBack?: boolean;
  viewport?: { width: number; height: number };
  viewportPinned?: boolean;
  pageId?: string;
  pages?: number;
  show?: boolean;
  fileChooser?: BrowserFileChooserState;
}

export function frameSizeFor(viewport: { width: number; height: number }): { width: number; height: number } {
  const scale = Math.min(DPR, MAX_FRAME_WIDTH / viewport.width, MAX_FRAME_HEIGHT / viewport.height);
  return {
    width: Math.max(2, Math.round(viewport.width * scale)),
    height: Math.max(2, Math.round(viewport.height * scale)),
  };
}

const LOCAL_HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:]+\])(?::\d+)?(?:[/?#].*)?$/i;
const DOMAIN_HOST = /^(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i;

/** A URL from what was typed: a web address as it is, an address without its scheme, else a search for the words. */
export function addressOf(typed: string): string {
  const text = typed.trim();
  if (!text) throw new EngineError("invalid_input", "Give a web address (or words to search for).");
  if (/^file:/i.test(text)) throw new EngineError("invalid_input", "The browser opens web pages, not this computer's files; a game's own page is at omg preview's address.");
  if (/^https?:\/\//i.test(text) || text === "about:blank") return text;
  if (!/\s/.test(text)) {
    if (LOCAL_HOST.test(text)) return `http://${text}`;
    if (DOMAIN_HOST.test(text)) return `https://${text}`;
  }
  return SEARCH + encodeURIComponent(text);
}

/** Saves a Playwright download exclusively under `folder`, numbering collisions so existing files are never overwritten. */
export async function saveDownload(download: Download, folder: string): Promise<string | undefined> {
  const name = download.suggestedFilename().replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").replace(/^\.+/, "") || "download";
  const extension = path.extname(name);
  try {
    const temporary = await download.path();
    if (!temporary) return undefined;
    await mkdir(folder, { recursive: true });
    for (let number = 0; number < 1000; number++) {
      const file = path.join(folder, number ? `${path.basename(name, extension)} (${number})${extension}` : name);
      const saved = await copyFile(temporary, file, constants.COPYFILE_EXCL).then(
        () => true,
        (cause: NodeJS.ErrnoException) => {
          if (cause.code === "EEXIST") return false;
          throw cause;
        },
      );
      if (saved) return file;
    }
  } catch {}
  return undefined;
}

export function defaultDownloadFolder(): string {
  return process.env.OMG_DOWNLOADS || path.join(os.homedir(), "Downloads");
}

export function pageIdOf(tab: Tab): string {
  return `p${tab.pageSeq}`;
}

export function fileChooserOf(tab: Tab): BrowserFileChooserState | undefined {
  const fc = tab.fileChooser;
  if (!fc || fc.claimed || fc.pageId !== pageIdOf(tab) || fc.page.isClosed()) return undefined;
  return {
    id: fc.id,
    pageId: fc.pageId,
    origin: fc.origin,
    multiple: fc.multiple,
    directory: fc.directory,
    ...(fc.accept ? { accept: fc.accept } : {}),
  };
}

function docUrlOf(rawUrl: string): string {
  const hash = rawUrl.indexOf("#");
  return hash === -1 ? rawUrl : rawUrl.slice(0, hash);
}

function originOf(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
  } catch {}
  const cleaned = redactSecrets(rawUrl).trim();
  return cleaned && cleaned !== "about:blank" ? cleaned.slice(0, 120) : "this page";
}

function sanitizeUploadSegment(raw: string, fallback: string): string {
  let safe = raw.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").replace(/[. ]+$/, "").trim();
  if (!safe || safe === "." || safe === "..") safe = fallback;
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\.|$)/i.test(safe)) safe = `_${safe}`;
  return safe.slice(0, 200);
}

function sanitizeUploadName(raw: string): string {
  const base = path.basename(raw.replaceAll("\\", "/")).replace(/^\.+/, "");
  return sanitizeUploadSegment(base, "upload");
}

function sanitizeRelativeSegments(raw: string): string[] {
  const normalized = raw.replaceAll("\\", "/").replace(/^\/+/, "");
  const rawParts = normalized.split("/").filter((part) => part.length > 0);
  if (!rawParts.length) throw new EngineError("invalid_input", "Uploaded directory entry has an empty path.");
  const parts: string[] = [];
  for (const rawPart of rawParts) {
    if (rawPart === "." || rawPart === "..") throw new EngineError("invalid_input", "Uploaded directory path cannot contain '.' or '..'.");
    const safe = sanitizeUploadSegment(rawPart, "");
    if (!safe) throw new EngineError("invalid_input", "Uploaded directory path contains an invalid segment.");
    parts.push(safe);
  }
  return parts;
}

export class SharedBrowser {
  readonly #home: string;
  readonly #profile: string;
  readonly #changed: (project: string, state: BrowserState) => void;
  #context?: Promise<BrowserContext>;
  /** Closing the browser and clearing its profile, which opening it again waits for. */
  #closing: Promise<void> = Promise.resolve();
  readonly #tabs = new Map<string, Tab>();
  readonly #opening = new Map<string, Promise<Tab>>();
  readonly #queues = new Map<string, Promise<void>>();
  #chooserSeq = 0;
  #idle?: NodeJS.Timeout;

  constructor(home: string, changed: (project: string, state: BrowserState) => void) {
    this.#home = home;
    this.#profile = path.join(home, "browser");
    this.#changed = changed;
  }

  /** Runs `work` serially for `project`'s tab so concurrent agent calls cannot race on the same page or files. */
  enqueue<T>(project: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(project) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => next);
    this.#queues.set(project, tail);
    return previous
      .catch(() => {})
      .then(work)
      .finally(() => {
        release();
        if (this.#queues.get(project) === tail) this.#queues.delete(project);
      });
  }

  #open(): Promise<BrowserContext> {
    if (this.#context) return this.#context;
    const opening: Promise<BrowserContext> = this.#closing
      .catch(() => {})
      .then(() => launchProfile(this.#profile, DEFAULT_VIEWPORT, DPR))
      .then(
        (context) => {
          context.on("close", () => {
            if (this.#context !== opening) return;
            this.#context = undefined;
            for (const [project, tab] of this.#tabs) this.#drop(project, tab);
          });
          context.on("page", (page) => void this.#adopt(page));
          return context;
        },
        (cause: unknown) => {
          if (this.#context === opening) this.#context = undefined;
          throw cause;
        },
      );
    this.#context ??= opening;
    return this.#context;
  }

  #isKnown(page: Page): boolean {
    for (const tab of this.#tabs.values()) if (tab.pages.includes(page)) return true;
    return false;
  }

  async #adopt(page: Page): Promise<void> {
    if (this.#isKnown(page)) return;
    const opener = await page.opener().catch(() => null);
    if (this.#opening.size) await Promise.allSettled(this.#opening.values());
    if (this.#isKnown(page) || page.isClosed()) return;
    // Prefer the real opener; only adopt an opener-less popup when a single project tab is active so multi-project
    // work can never cross-attach a popup to the wrong project.
    const found =
      (opener ? [...this.#tabs].find(([, tab]) => tab.pages.includes(opener)) : undefined) ??
      (this.#tabs.size === 1 ? [...this.#tabs][0] : undefined);
    if (!found) {
      await page.close().catch(() => {});
      return;
    }
    const [project, tab] = found;
    if (tab.pages.includes(page)) return;
    tab.pages.push(page);
    tab.pageSeq += 1;
    tab.frame = undefined;
    tab.framePageId = undefined;
    this.#clearChooser(project, tab, false);
    await page.setViewportSize(tab.viewport).catch(() => {});
    this.#watch(project, tab, page);
    this.#sync(tab);
    this.tell(project);
  }

  #clearChooser(project: string, tab: Tab, notify: boolean): void {
    const fc = tab.fileChooser;
    if (!fc) return;
    tab.fileChooser = undefined;
    clearTimeout(fc.timer);
    void fc.chooser.element().dispose().catch(() => {});
    if (notify) this.tell(project);
  }

  #clearStagedUploads(tab: Tab, page?: Page): void {
    for (const batch of tab.stagedUploads) {
      if (page && batch.page !== page) continue;
      tab.stagedUploads.delete(batch);
      clearTimeout(batch.timer);
      void rm(batch.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async #onFileChooser(project: string, tab: Tab, page: Page, chooser: FileChooser): Promise<void> {
    if (this.#tabs.get(project) !== tab || this.page(tab) !== page || page.isClosed()) {
      void chooser.element().dispose().catch(() => {});
      return;
    }
    const seq = ++this.#chooserSeq;
    tab.latestChooserSeq = seq;
    const pageId = pageIdOf(tab);
    const element = chooser.element();
    const [frame, meta] = await Promise.all([
      element.ownerFrame().catch(() => null),
      element
        .evaluate((el) => {
          const node = el as { webkitdirectory?: boolean; getAttribute?: (name: string) => string | null };
          const accept = node.getAttribute?.("accept")?.trim() ?? "";
          return { directory: Boolean(node.webkitdirectory), accept };
        })
        .catch(() => ({ directory: false, accept: "" })),
    ]);
    if (
      this.#tabs.get(project) !== tab ||
      this.page(tab) !== page ||
      page.isClosed() ||
      pageIdOf(tab) !== pageId ||
      tab.latestChooserSeq !== seq ||
      frame?.isDetached()
    ) {
      void element.dispose().catch(() => {});
      return;
    }
    this.#clearChooser(project, tab, false);
    const id = `fc${seq}`;
    const origin = originOf(frame?.url() || page.url());
    const cleanAccept = redactSecrets(meta.accept.replace(/[\r\n\0]+/g, " ").trim());
    const accept = cleanAccept && cleanAccept.length <= 500 ? cleanAccept : undefined;
    const timer = setTimeout(() => {
      if (tab.fileChooser?.id === id) this.#clearChooser(project, tab, true);
    }, CHOOSER_TTL_MS);
    timer.unref();
    tab.fileChooser = {
      id,
      pageId,
      page,
      ...(frame ? { frame } : {}),
      origin,
      multiple: chooser.isMultiple(),
      directory: meta.directory,
      ...(accept ? { accept } : {}),
      chooser,
      claimed: false,
      timer,
    };
    this.tell(project);
  }

  cancelFileChooser(project: string, tab: Tab, chooserId?: string): boolean {
    const fc = tab.fileChooser;
    if (!fc || fc.claimed) return false;
    if (chooserId && fc.id !== chooserId) return false;
    this.#clearChooser(project, tab, true);
    return true;
  }

  /**
   * Fulfills a pending `filechooser` strictly from engine-owned files staged under `<home>/uploads`.
   * Small regular files transfer via Playwright `FilePayload` (unlinking the temp file immediately);
   * large files and directories move into a per-batch staging directory cleaned up when the document unloads or expires.
   */
  async fulfillFileChooser(
    project: string,
    tab: Tab,
    input: { chooserId: string; pageId: string; uploads: readonly BrowserUploadItem[] },
  ): Promise<string> {
    const fc = tab.fileChooser;
    if (!fc || fc.claimed || fc.id !== input.chooserId || fc.pageId !== input.pageId || pageIdOf(tab) !== input.pageId || this.page(tab) !== fc.page || fc.page.isClosed()) {
      throw new EngineError("conflict", "The file picker is no longer active. Click the upload button on the page again.");
    }
    const maxCount = fc.directory ? MAX_DIRECTORY_UPLOAD_FILES : MAX_UPLOAD_FILES;
    if (!input.uploads.length || input.uploads.length > maxCount) {
      throw new EngineError("invalid_input", `Choose between 1 and ${maxCount} files.`);
    }
    if (!fc.directory && !fc.multiple && input.uploads.length > 1) {
      throw new EngineError("invalid_input", "This upload field accepts only one file.");
    }
    // Validate directory relative paths up front before claiming the chooser so malformed requests do not consume it.
    const parsedSegments = fc.directory
      ? input.uploads.map((item) => sanitizeRelativeSegments(item.relativePath || item.name))
      : undefined;

    // Atomically claim before any async filesystem or Playwright I/O so concurrent callers cannot double-submit.
    fc.claimed = true;
    tab.fileChooser = undefined;
    clearTimeout(fc.timer);
    this.tell(project);

    const disposeElement = () => void fc.chooser.element().dispose().catch(() => {});
    const verified: { file: string; size: number; item: BrowserUploadItem }[] = [];
    let stageDir: string | undefined;
    try {
      for (const item of input.uploads) {
        if (!path.isAbsolute(item.path)) throw new EngineError("invalid_input", "Uploaded file must come from the upload endpoint.");
        if (!UPLOAD_FILE_PATTERN.test(path.basename(item.path))) {
          throw new EngineError("invalid_input", "Uploaded file is not a valid staged upload.");
        }
      }
      const uploadsDir = path.join(this.#home, UPLOADS);
      const dirInfo = await lstat(uploadsDir).catch(() => {
        throw new EngineError("invalid_input", "Uploaded file is missing or expired.");
      });
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        throw new EngineError("invalid_input", "Upload staging directory is invalid.");
      }
      const uploadsRoot = await realpath(uploadsDir).catch(() => {
        throw new EngineError("invalid_input", "Uploaded file is missing or expired.");
      });
      const seen = new Set<string>();
      let totalBytes = 0;
      for (const item of input.uploads) {
        const info = await lstat(item.path).catch(() => {
          throw new EngineError("invalid_input", "Uploaded file is missing or already consumed.");
        });
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new EngineError("invalid_input", "Uploaded file must be a regular staged file.");
        }
        const real = await realpath(item.path).catch(() => {
          throw new EngineError("invalid_input", "Uploaded file is missing or already consumed.");
        });
        if (!samePath(path.dirname(real), uploadsRoot)) {
          throw new EngineError("invalid_input", "Uploaded file must stay inside the engine upload directory.");
        }
        if (seen.has(real)) throw new EngineError("invalid_input", "Duplicate staged upload reference.");
        seen.add(real);
        totalBytes += info.size;
        if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
          throw new EngineError("invalid_input", `Selected files exceed the ${Math.round(MAX_TOTAL_UPLOAD_BYTES / (1024 * 1024))} MB limit.`);
        }
        verified.push({ file: real, size: info.size, item });
      }

      if (fc.page.isClosed() || pageIdOf(tab) !== input.pageId) {
        throw new EngineError("conflict", "The page changed before the files could be attached.");
      }

      if (!fc.directory && totalBytes <= MAX_INLINE_PAYLOAD_BYTES) {
        const payloads: { name: string; mimeType: string; buffer: Buffer }[] = [];
        const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        let readBytes = 0;
        for (const entry of verified) {
          const handle = await open(entry.file, openFlags);
          let buffer: Buffer;
          try {
            const fdStat = await handle.stat();
            if (!fdStat.isFile()) throw new EngineError("invalid_input", "Uploaded file must be a regular staged file.");
            readBytes += fdStat.size;
            if (readBytes > MAX_INLINE_PAYLOAD_BYTES) {
              throw new EngineError("invalid_input", "Uploaded file size changed during transfer.");
            }
            buffer = await handle.readFile();
          } finally {
            await handle.close().catch(() => {});
          }
          await rm(entry.file, { force: true }).catch(() => {});
          payloads.push({
            name: sanitizeUploadName(entry.item.name),
            mimeType: entry.item.mimeType?.trim() || "application/octet-stream",
            buffer,
          });
        }
        await fc.chooser.setFiles(payloads);
        return payloads.length === 1 ? `Selected ${payloads[0]!.name}.` : `Selected ${payloads.length} files.`;
      }

      stageDir = path.join(uploadsRoot, `browser-${randomUUID()}`);
      await mkdir(stageDir, { recursive: true, mode: 0o700 });

      if (fc.directory) {
        const firstRoots = new Set(parsedSegments!.map((segments) => (segments.length > 1 ? segments[0]! : "")));
        const onlyRoot = firstRoots.size === 1 ? [...firstRoots][0] : undefined;
        const rootDir = path.join(stageDir, onlyRoot || "folder");
        await mkdir(rootDir, { recursive: true, mode: 0o700 });
        const seenDest = new Set<string>();
        for (let i = 0; i < verified.length; i++) {
          const segments = parsedSegments![i]!;
          const rel = firstRoots.size === 1 && segments.length > 1 ? segments.slice(1) : segments;
          const destKey = rel.join("/").toLowerCase();
          if (seenDest.has(destKey)) throw new EngineError("invalid_input", "Duplicate file path inside uploaded folder.");
          seenDest.add(destKey);
          const dest = path.join(rootDir, ...rel);
          await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
          await rename(verified[i]!.file, dest);
        }
        await fc.chooser.setFiles(rootDir);
      } else {
        const usedNames = new Set<string>();
        const stagedPaths: string[] = [];
        for (const entry of verified) {
          const base = sanitizeUploadName(entry.item.name);
          const ext = path.extname(base);
          const stem = ext ? base.slice(0, -ext.length) : base;
          let candidate = base;
          for (let n = 1; usedNames.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
          usedNames.add(candidate.toLowerCase());
          const dest = path.join(stageDir, candidate);
          await rename(entry.file, dest);
          stagedPaths.push(dest);
        }
        await fc.chooser.setFiles(stagedPaths);
      }

      if (fc.page.isClosed() || pageIdOf(tab) !== input.pageId || this.#tabs.get(project) !== tab) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        stageDir = undefined;
        throw new EngineError("conflict", "The page changed before the files could be attached.");
      }

      const dirToClean = stageDir;
      stageDir = undefined;
      const batch: StagedUploadBatch = {
        dir: dirToClean,
        page: fc.page,
        timer: setTimeout(() => {
          tab.stagedUploads.delete(batch);
          void rm(dirToClean, { recursive: true, force: true }).catch(() => {});
        }, STAGED_UPLOAD_TTL_MS),
      };
      batch.timer.unref();
      tab.stagedUploads.add(batch);
      return fc.directory
        ? `Selected folder (${verified.length} ${verified.length === 1 ? "file" : "files"}).`
        : verified.length === 1
          ? `Selected ${sanitizeUploadName(verified[0]!.item.name)}.`
          : `Selected ${verified.length} files.`;
    } catch (cause) {
      if (stageDir) await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      for (const entry of verified) await rm(entry.file, { force: true }).catch(() => {});
      throw cause;
    } finally {
      disposeElement();
    }
  }

  #watch(project: string, tab: Tab, page: Page): void {
    tab.pageDocUrls.set(page, docUrlOf(page.url()));
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        const nextDoc = docUrlOf(frame.url());
        const prevDoc = tab.pageDocUrls.get(page);
        tab.pageDocUrls.set(page, nextDoc);
        tab.pageSeq += 1;
        tab.frame = undefined;
        tab.framePageId = undefined;
        this.#clearChooser(project, tab, false);
        if (prevDoc !== undefined && prevDoc !== nextDoc) this.#clearStagedUploads(tab, page);
        this.tell(project);
      } else if (tab.fileChooser?.frame === frame) {
        this.#clearChooser(project, tab, true);
      }
    });
    page.on("framedetached", (frame) => {
      if (tab.fileChooser?.frame === frame) this.#clearChooser(project, tab, true);
    });
    page.on("filechooser", (chooser) => {
      void this.#onFileChooser(project, tab, page, chooser);
    });
    page.on("load", () => this.tell(project));
    page.on("dialog", (dialog) => {
      const text = `${dialog.type()}: ${dialog.message().slice(0, 200)}`;
      tab.dialogs.push(text);
      if (tab.dialogs.length > MAX_DIAGNOSTICS) tab.dialogs.shift();
      void dialog.dismiss().catch(() => {});
    });
    page.on("pageerror", (error) => {
      tab.errors.push(`pageerror: ${error.message.split("\n")[0]}`);
      if (tab.errors.length > MAX_DIAGNOSTICS) tab.errors.shift();
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      tab.errors.push(`console.error: ${message.text().slice(0, 240)}`);
      if (tab.errors.length > MAX_DIAGNOSTICS) tab.errors.shift();
    });
    page.on("download", (download) => {
      if (tab.downloadWaiter) {
        tab.downloadWaiter.captured.push(saveDownload(download, tab.downloadWaiter.folder));
      } else {
        void saveDownload(download, defaultDownloadFolder());
      }
    });
    page.on("close", () => {
      if (tab.fileChooser?.page === page) this.#clearChooser(project, tab, false);
      this.#clearStagedUploads(tab, page);
      tab.pages = tab.pages.filter((each) => each !== page);
      if (!tab.pages.length) return this.#drop(project, tab);
      tab.pageSeq += 1;
      tab.frame = undefined;
      tab.framePageId = undefined;
      this.#sync(tab);
      this.tell(project);
    });
  }

  #drop(project: string, tab: Tab): void {
    if (this.#tabs.get(project) !== tab) return;
    this.#tabs.delete(project);
    this.#clearChooser(project, tab, false);
    this.#clearStagedUploads(tab);
    for (const viewer of tab.viewers) if (!viewer.destroyed && !viewer.writableEnded) viewer.end();
    tab.viewers.clear();
    this.#changed(project, { open: false });
  }

  /** The project's tab, opened (and the browser started) when `open`; undefined when it has none and isn't to open one. */
  async tab(project: string, open = true): Promise<Tab | undefined> {
    this.#touch();
    const found = this.#tabs.get(project);
    if (found) return found;
    if (!open) return undefined;
    let opening = this.#opening.get(project);
    if (!opening) {
      opening = this.#newTab(project).finally(() => this.#opening.delete(project));
      this.#opening.set(project, opening);
    }
    return opening;
  }

  async #newTab(project: string): Promise<Tab> {
    const context = await this.#open();
    const taken = new Set([...this.#tabs.values()].flatMap((tab) => tab.pages));
    const blank = context.pages().find((page) => page.url() === "about:blank" && !taken.has(page));
    const page = blank ?? (await context.newPage());
    const tab: Tab = {
      pages: [page],
      viewers: new Set(),
      viewport: page.viewportSize() ?? DEFAULT_VIEWPORT,
      viewportPinned: false,
      streaming: Promise.resolve(),
      pageSeq: 1,
      stateSeq: 0,
      pendingShow: false,
      dialogs: [],
      errors: [],
      latestChooserSeq: 0,
      stagedUploads: new Set(),
      pageDocUrls: new WeakMap(),
    };
    this.#tabs.set(project, tab);
    this.#watch(project, tab, page);
    return tab;
  }

  page(tab: Tab): Page {
    return tab.pages.at(-1)!;
  }

  async state(project: string, show?: boolean): Promise<BrowserState> {
    const tab = this.#tabs.get(project);
    if (!tab) return { open: false };
    const page = this.page(tab);
    const title = await page.title().catch(() => "");
    const history = await page.evaluate<number>("history.length").catch(() => 1);
    const fileChooser = fileChooserOf(tab);
    return {
      open: true,
      url: page.url(),
      title,
      canGoBack: history > 1 || tab.pages.length > 1,
      viewport: tab.viewport,
      viewportPinned: tab.viewportPinned,
      pageId: pageIdOf(tab),
      pages: tab.pages.length,
      ...(show ? { show: true } : {}),
      ...(fileChooser ? { fileChooser } : {}),
    };
  }

  tell(project: string, show?: boolean): void {
    const tab = this.#tabs.get(project);
    if (!tab) return;
    if (show) tab.pendingShow = true;
    const seq = ++tab.stateSeq;
    void this.state(project).then((state) => {
      if (this.#tabs.get(project) !== tab || tab.stateSeq !== seq) return;
      const reveal = tab.pendingShow;
      tab.pendingShow = false;
      this.#changed(project, reveal ? { ...state, show: true } : state);
    });
  }

  /** Back in the tab's history, or closes a popup that has no back history of its own. */
  async back(tab: Tab): Promise<void> {
    const page = this.page(tab);
    const history = await page.evaluate<number>("history.length").catch(() => 1);
    if (history <= 1 && tab.pages.length > 1) {
      await page.close().catch(() => {});
      return;
    }
    const went = await page.goBack({ timeout: LOAD_MS });
    if (!went && tab.pages.length > 1) await page.close().catch(() => {});
  }

  /** Closes and drops `project`'s tab (e.g. before the project is renamed or forgotten). */
  async closeTab(project: string): Promise<void> {
    const opening = this.#opening.get(project);
    if (opening) await opening.catch(() => {});
    const tab = this.#tabs.get(project);
    if (!tab) return;
    const pages = [...tab.pages];
    this.#drop(project, tab);
    await Promise.all(pages.map((page) => page.close().catch(() => {})));
  }

  /** Streams an already-open tab's frames to `viewer` until it goes; returns false when the project has no open tab. */
  async watch(project: string, viewer: ServerResponse): Promise<boolean> {
    let gone = false;
    const markGone = () => (gone = true);
    viewer.on("close", markGone);
    viewer.on("error", markGone);
    const tab = await this.tab(project, false);
    viewer.off("close", markGone);
    viewer.off("error", markGone);
    if (!tab) return false;
    if (gone || viewer.destroyed || viewer.writableEnded) return true;
    viewer.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
    tab.viewers.add(viewer);
    const detach = () => {
      if (!tab.viewers.delete(viewer)) return;
      if (!tab.viewers.size) {
        tab.frame = undefined;
        tab.framePageId = undefined;
      }
      this.#touch();
      this.#sync(tab);
    };
    viewer.on("close", detach);
    viewer.on("error", detach);
    if (tab.frame && tab.framePageId === pageIdOf(tab) && !sendFrame(viewer, tab.frame)) {
      detach();
      return true;
    }
    this.#sync(tab);
    this.tell(project);
    return true;
  }

  #sync(tab: Tab, again = false): void {
    tab.streaming = tab.streaming.then(async () => {
      const wanted = tab.viewers.size ? this.page(tab) : undefined;
      if (tab.streamed === wanted && !again) return;
      if (tab.streamed) await tab.streamed.screencast.stop().catch(() => {});
      tab.streamed = undefined;
      if (!wanted || wanted.isClosed()) return;
      const pushFrame = (data: Buffer) => {
        if (this.page(tab) !== wanted) return;
        tab.frame = data;
        tab.framePageId = pageIdOf(tab);
        let dropped = false;
        for (const viewer of tab.viewers) {
          if (!sendFrame(viewer, data)) {
            tab.viewers.delete(viewer);
            dropped = true;
          }
        }
        if (dropped && !tab.viewers.size) this.#sync(tab);
      };
      let received = false;
      const started = await wanted.screencast
        .start({
          fps: FPS,
          quality: QUALITY,
          size: frameSizeFor(tab.viewport),
          onFrame: ({ data }) => {
            received = true;
            pushFrame(data);
          },
        })
        .then(
          () => true,
          () => false,
        );
      if (!started) return;
      tab.streamed = wanted;
      if (again && !received && tab.viewers.size && !wanted.isClosed()) {
        const shot = await wanted.screenshot({ type: "jpeg", quality: QUALITY, timeout: 3_000 }).catch(() => undefined);
        if (shot && !received && tab.streamed === wanted) pushFrame(shot);
      }
    });
  }

  /** Updates the tab's viewport; `pin` locks it against initial panel auto-resize when requested explicitly by an agent. */
  async resize(project: string, tab: Tab, width: number, height: number, pin?: boolean): Promise<void> {
    if (pin !== undefined) tab.viewportPinned = pin;
    if (tab.viewport.width === width && tab.viewport.height === height) return;
    tab.viewport = { width, height };
    tab.frame = undefined;
    tab.framePageId = undefined;
    await Promise.all(tab.pages.map((page) => page.setViewportSize(tab.viewport).catch(() => {})));
    this.tell(project);
    this.#sync(tab, true);
  }

  #touch(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => {
      if (this.watched) return this.#touch();
      void this.close();
    }, IDLE_MS);
    this.#idle.unref();
  }

  get watched(): boolean {
    return [...this.#tabs.values()].some((tab) => tab.viewers.size > 0);
  }

  close(): Promise<void> {
    clearTimeout(this.#idle);
    const context = this.#context;
    this.#context = undefined;
    for (const [project, tab] of this.#tabs) this.#drop(project, tab);
    this.#closing = this.#closing
      .catch(() => {})
      .then(async () => {
        const resolved = await context?.catch(() => undefined);
        if (resolved) await closeContext(resolved);
      });
    return this.#closing;
  }

  /** Forgets every sign-in and cookie: the browser closes and its profile goes, before it can open again. */
  async clear(): Promise<void> {
    void this.close();
    const removing = this.#closing.then(() => rm(this.#profile, { recursive: true, force: true, maxRetries: 10 }));
    // Keep `#closing` recovered even if removing fails, so future opens aren't permanently wedged.
    this.#closing = removing.catch(() => {});
    await removing;
  }
}

const MAX_VIEWER_BUFFER_BYTES = 4 * 1024 * 1024;

function sendFrame(viewer: ServerResponse, frame: Buffer): boolean {
  if (viewer.destroyed || viewer.writableEnded) return false;
  if (viewer.writableLength > MAX_VIEWER_BUFFER_BYTES) {
    viewer.destroy();
    return false;
  }
  if (viewer.writableLength > frame.length * 3) return true;
  try {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(frame.length);
    viewer.write(length);
    viewer.write(frame);
    return true;
  } catch {
    return false;
  }
}
