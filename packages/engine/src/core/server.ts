import { randomUUID, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ACCESS_SCOPE_HEADER, CHAT_HEADER, CWD_HEADER, EVENTS_BOOT_HEADER, EVENTS_LATEST_HEADER, EVENTS_OLDEST_HEADER, MCP_CLIENT_HEADER, NO_BROWSER_HEADER, HTTP_STATUS, PAGE_HEADER, PROTOCOL_VERSION, type CallResponse, type EntryDescriptor, type ErrorBody, type JobState } from "@omg/protocol";
import { Default } from "typebox/value";
import type { EntryCatalog } from "./catalog.ts";
import { askFirst, asksInChat, type AskInChat, type PageCalls } from "./consent.ts";
import { isUnchangedPreview, LOCAL_ONLY_MESSAGE } from "./entry.ts";
import { EngineError, errorBody } from "./errors.ts";
import type { EventLog } from "./events.ts";
import type { ScopeResolver } from "./module.ts";
import type { UiChoices } from "./ui.ts";
import { jobOwner, type JobOwner, type Jobs, type ProjectResolver } from "./jobs.ts";
import { CALLBACK_PATH, type Account } from "../account/module.ts";
import type { Gateway } from "../gateway/module.ts";
import type { Lan } from "../lan/module.ts";
import { isClientDisconnect } from "./files.ts";
import { browserMayAsk, serveApp, type WebAccess } from "./web.ts";

/** A GET route a module adds under /v1/, behind the same sign-in as the rest. */
export type RouteHandler = (url: URL, response: ServerResponse, request?: IncomingMessage) => Promise<void>;

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
/** Un-finalized chunked uploads are dropped and unlinked after this long without a chunk or finish call. */
const STREAM_UPLOAD_IDLE_MS = 5 * 60_000;
const MAX_STREAM_UPLOADS = 32;
/** Where PUT /v1/uploads keeps files, in the engine's home; the entry that takes one removes it. */
export const UPLOADS = "uploads";
/** Below Codex's 60-second MCP timeout and Claude Code's 2-minute Bash default. */
export const DEFAULT_WAIT_MS = 45_000;
/** Matches the CLI's `--wait` / `OMG_WAIT` ceiling (3,600 s). */
const MAX_WAIT_MS = 60 * 60_000;
const MAX_SETTLE_MS = 5 * 60_000;
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;

export interface ServerOptions {
  catalog: EntryCatalog;
  jobs: Jobs;
  events: EventLog;
  /** The engine token; the local network listener has none and takes paired devices only. */
  token?: string;
  home: string;
  /** Called on every request, so an idle engine can stop itself. */
  onActivity?: () => void;
  /** Resolves when modules have finished loading their entries, or after `ms`. */
  settled?: (ms: number) => Promise<void>;
  /** Called as each call starts. */
  onCall?: (entry: EntryDescriptor, cwd: string | undefined) => void;
  /** Called right after a call creates a job, with the caller surface and validated input (for allowlisted telemetry). */
  onJobStarted?: (jobId: string, entry: EntryDescriptor, surface: "cli" | "mcp" | "web" | "chat", input: unknown) => void;
  /** Called on unexpected non-EngineError failures inside HTTP request handling. */
  onUnexpectedError?: (cause: unknown) => void;
  /** A call from an outside agent through `omg mcp`, by the client's name; throws to refuse it. */
  onMcpClient?: (client: string) => void;
  /** Browser sign-in; without it only the bearer token works. */
  web?: WebAccess;
  /** Resolves the built web UI served outside /v1/, letting the engine recover once the UI appears on disk. */
  webDirectory?: () => string | undefined;
  /** True when serving from an installed package rather than a source checkout. */
  packaged?: boolean;
  /** `GET /v1/<name>` routes from modules. */
  routes?: Map<string, RouteHandler>;
  /** `GET /v1/<name>` routes available on this computer's listener only. */
  localRoutes?: Map<string, RouteHandler>;
  /** GET /<name>/… routes from modules that need no sign-in: files for sandboxed frames, behind a secret in the path. */
  files?: Map<string, RouteHandler>;
  /** Set for the local network listener: paired devices, and the Host they must use. */
  lan?: Lan;
  /** The pages' choices (GET and PUT /v1/ui), on this computer's listener only. */
  ui?: UiChoices;
  /** Asks the person in the chat a paid or public call came from; true when they said yes. */
  askInChat?: AskInChat;
  /** Called as soon as a job started from a chat finishes with output files, before any waiting command returns. */
  onChatFiles?: (chat: string, cwd: string | undefined, files: string[]) => void;
  /** Holds calls from plugin pages to their plugin's rules. */
  pageCalls?: PageCalls;
  /** Resolves an owner-scoped catalog key (such as a Plugin Studio root) for a caller's working directory. */
  resolveScope?: ScopeResolver;
  /** Takes the browser back from signing in, at /auth/callback/<id>; this computer's listener only. */
  account?: Account;
  /** OhMyGame's model relay for agents, at /gateway/v1/; this computer's listener only. */
  gateway?: Gateway;
  /** Resolves a caller working directory to its canonical owning project root for job scoping. */
  resolveProject?: ProjectResolver;
  /** Maximum upload size in bytes for `/v1/uploads` (defaults to 2 GB). */
  maxUploadBytes?: number;
  /** Inactivity timeout for un-finalized chunked uploads under `/v1/uploads` (defaults to 5 minutes). */
  uploadIdleMs?: number;
}

export function createEngineServer(options: ServerOptions): Server {
  const expected = options.token ? Buffer.from(options.token) : undefined;
  const maxUploadBytes = options.maxUploadBytes ?? MAX_UPLOAD_BYTES;
  const uploadIdleMs = options.uploadIdleMs ?? STREAM_UPLOAD_IDLE_MS;
  interface StreamUpload {
    file: string;
    bytes: number;
    busy: boolean;
    closed: boolean;
    activeStream?: ReturnType<typeof createWriteStream>;
    writing?: Promise<void>;
    timer?: NodeJS.Timeout;
  }
  const streamUploads = new Map<string, StreamUpload>();
  const disposeStreamUpload = async (id: string): Promise<boolean> => {
    const session = streamUploads.get(id);
    if (!session) return false;
    streamUploads.delete(id);
    session.closed = true;
    clearTimeout(session.timer);
    session.timer = undefined;
    session.activeStream?.destroy();
    if (session.writing) await session.writing.catch(() => {});
    await rm(session.file, { force: true }).catch(() => {});
    return true;
  };
  const armStreamUpload = (id: string, session: StreamUpload): void => {
    clearTimeout(session.timer);
    if (uploadIdleMs <= 0) return;
    session.timer = setTimeout(() => {
      void disposeStreamUpload(id);
    }, uploadIdleMs);
    session.timer.unref();
  };
  const authorized = (request: IncomingMessage) => {
    const header = request.headers.authorization ?? "";
    const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
    if (expected && given.length === expected.length && timingSafeEqual(given, expected)) return true;
    return (options.web?.allows(request) ?? false) || (options.lan?.allowsCall(request) ?? false);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((cause) => {
      if (!(cause instanceof EngineError) && !isClientDisconnect(cause, request, response)) options.onUnexpectedError?.(cause);
      if (!response.headersSent && !response.destroyed) send(response, statusOf(errorBody(cause)), { ok: false, error: errorBody(cause) });
      else response.destroy();
    });
  });
  server.on("close", () => {
    for (const id of streamUploads.keys()) void disposeStreamUpload(id);
  });
  return server;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://engine");
    const parts = url.pathname.split("/").filter(Boolean);
    // Only known hosts: a page on another name that resolves here (DNS rebinding) gets nothing.
    if (options.lan ? request.headers.host !== options.lan.host : !isLoopbackHost(request.headers.host))
      return fail(response, new EngineError("not_found", "Unknown host"));
    if (parts[0] === "gateway" && options.gateway) {
      options.onActivity?.();
      // A model's answer can stream for minutes: the engine isn't idle meanwhile.
      const busy = setInterval(() => options.onActivity?.(), HEARTBEAT_MS);
      response.on("close", () => clearInterval(busy));
      return options.gateway.handle(request, response, url);
    }
    const files = request.method === "GET" && parts[0] ? options.files?.get(parts[0]) : undefined;
    if (files) {
      options.onActivity?.();
      return files(url, response, request);
    }
    if (parts[0] !== "v1") {
      if (request.method === "GET" && options.account && url.pathname.startsWith(CALLBACK_PATH)) {
        options.onActivity?.();
        return options.account.callback(url, response);
      }
      if (request.method === "GET" && (options.web || options.lan)) {
        options.onActivity?.();
        return serveApp(options.webDirectory?.(), url.pathname, response, String(request.headers["accept-encoding"] ?? ""), request, options.packaged);
      }
      return fail(response, new EngineError("not_found", `No route ${url.pathname}`));
    }
    response.setHeader(ACCESS_SCOPE_HEADER, options.lan ? "lan" : "local");
    if (request.method === "GET" && parts[1] === "health" && parts.length === 2) {
      options.onActivity?.();
      return send(response, 200, { ok: true, protocolVersion: PROTOCOL_VERSION, pid: process.pid });
    }
    if (request.method === "POST" && parts[1] === "login" && parts.length === 2 && options.web) {
      if (!browserMayAsk(request)) return fail(response, new EngineError("unauthorized", "Cross-origin sign-in is not allowed."));
      const { code } = (await readJsonBody(request)) as { code?: unknown };
      const session = typeof code === "string" ? options.web.redeem(code) : undefined;
      if (!session) return fail(response, new EngineError("unauthorized", "This sign-in link was used or has expired. Run `omg open` for a new one."));
      options.onActivity?.();
      response.setHeader("set-cookie", options.web.cookie(session));
      return send(response, 200, { ok: true });
    }
    if (request.method === "POST" && parts[1] === "pair" && parts.length === 2 && options.lan) {
      if (!browserMayAsk(request)) return fail(response, new EngineError("unauthorized", "Cross-origin pairing is not allowed."));
      const { code } = (await readJsonBody(request)) as { code?: unknown };
      if (typeof code !== "string" || !options.lan.codes.redeem(code)) {
        response.once("finish", () => options.lan?.reconcileIdle());
        return fail(response, new EngineError("unauthorized", "This code was used, has expired or is wrong. Run `omg device pair` on the computer for a new one."));
      }
      options.onActivity?.();
      const { device, token } = options.lan.devices.add(request.headers["user-agent"]);
      options.lan.reconcileIdle();
      // Kept before the phone gets its cookie, so an engine that restarts right after still knows it.
      await options.lan.devices.flush();
      options.lan.notifyDevices();
      response.setHeader("set-cookie", options.lan.devices.cookie(token));
      return send(response, 200, { ok: true, device });
    }
    if (!authorized(request))
      return fail(
        response,
        options.lan
          ? new EngineError("unauthorized", "This device isn't paired. Run `omg device pair` on the computer and scan the code.")
          : new EngineError(
              "unauthorized",
              "Missing or wrong engine token. The engine may have restarted; read its URL and token from run/endpoint.json under OMG_HOME (default ~/.ohmygame/run/endpoint.json).",
              { retryable: true },
            ),
      );
    options.onActivity?.();

    // Stamp every authenticated response with this boot's pre-request event watermark so browsers skip prior history on
    // their first SSE open without missing events emitted between initial reads and `pageSettled` (even on paired phones).
    response.setHeader(EVENTS_BOOT_HEADER, options.events.boot);
    response.setHeader(EVENTS_LATEST_HEADER, String(options.events.latest));
    const route = `${request.method} ${parts.slice(1, 2).join("/")}`;
    if (route === "GET catalog" && parts.length === 2) {
      const settle = Math.min(Number(url.searchParams.get("settle") ?? 0) || 0, MAX_SETTLE_MS);
      if (settle > 0) await options.settled?.(settle);
      const projectScope = url.searchParams.get("scope") === "project";
      const cwd = projectScope ? parseCwdHeader(request) : undefined;
      const scopeKey = cwd && options.resolveScope ? await options.resolveScope(cwd, { wake: true }) : undefined;
      const { json, bytes } = scopeKey ? options.catalog.serializedForScope(scopeKey) : options.catalog.serialized();
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": bytes });
      response.end(json);
      return;
    }
    if (route === "POST call" && parts.length === 3) return call(request, response, decodeSegment(parts[2]!), url);
    if (route === "GET jobs" && parts.length === 2) {
      const owner = jobOwner(parseChatHeader(request), parseCwdHeader(request), options.resolveProject);
      return send(response, 200, { ok: true, jobs: options.jobs.list(owner).map(({ result: _result, ...summary }) => summary) });
    }
    if (route === "GET jobs" && parts.length === 3) {
      const owner = jobOwner(parseChatHeader(request), parseCwdHeader(request), options.resolveProject);
      await waitAndRespond(request, response, parts[2]!, waitParameter(url, 0), false, owner);
      return;
    }
    if (route === "POST jobs" && parts.length === 4 && parts[3] === "cancel") {
      const owner = jobOwner(parseChatHeader(request), parseCwdHeader(request), options.resolveProject);
      return sendJob(response, options.jobs.cancel(parts[2]!, undefined, owner));
    }
    if (route === "GET events" && parts.length === 2) return stream(request, response, Number(url.searchParams.get("since") ?? 0) || 0);
    if (route === "PUT uploads" && parts.length === 2) return upload(request, response, url);
    if (route === "POST uploads" && parts.length === 2) return startUpload(request, response, url);
    if (route === "PATCH uploads" && parts.length === 3) return appendUpload(request, response, decodeSegment(parts[2]!));
    if (route === "POST uploads" && parts.length === 4 && parts[3] === "finish") return finishUpload(response, decodeSegment(parts[2]!));
    if (route === "DELETE uploads" && parts.length === 3) return abortUpload(response, decodeSegment(parts[2]!));
    if (route === "GET ui" && parts.length === 2 && options.ui) {
      // Capture the event watermark before awaiting the async read so concurrent PUTs are replayed rather than skipped.
      const event = options.events.latest;
      const ui = await options.ui.snapshot();
      return send(response, 200, { ok: true, values: ui.values, event, ...(ui.unreadable ? { unreadable: true } : {}) });
    }
    if (route === "PUT ui" && parts.length === 2 && options.ui) {
      const { values, ifValues } = await readJsonBody(request);
      const changed = await options.ui.change(values, ifValues);
      if (Object.keys(changed).length) options.events.publish("ui.changed", { values: changed });
      return send(response, 200, { ok: true, changed });
    }
    if ((request.method === "GET" || (request.method === "HEAD" && parts[1] === "files")) && parts.length === 2) {
      const handler = options.routes?.get(parts[1]!) ?? (options.lan ? undefined : options.localRoutes?.get(parts[1]!));
      if (handler) {
        if (!options.lan) return handler(url, response, request);
        // Paired LAN devices can hold open streaming routes; drop them at once on revoke.
        const stopRevoke = options.lan.devices.onRevoke(() => {
          if (authorized(request)) return;
          stopRevoke();
          if (!response.destroyed && !response.writableEnded) response.end();
        });
        const cleanup = () => stopRevoke();
        response.once("close", cleanup);
        response.once("finish", cleanup);
        try {
          return await handler(url, response, request);
        } finally {
          if (response.writableEnded || response.destroyed) cleanup();
        }
      }
    }
    return fail(response, new EngineError("not_found", `No route ${request.method} ${url.pathname}`));
  }

  async function call(request: IncomingMessage, response: ServerResponse, name: string, url: URL): Promise<void> {
    const cwd = parseCwdHeader(request);
    const chat = parseChatHeader(request);
    let scopeKey = cwd && options.resolveScope ? await options.resolveScope(cwd, { wake: false }) : undefined;
    let entry = options.catalog.getForScope(name, scopeKey);
    // Entries still loading (the old app's, plugins') or dormant Studio plugins are worth a wait/wake before saying not found.
    if (!entry) {
      if (options.settled) await options.settled(LOADING_WAIT_MS);
      if (cwd && options.resolveScope) scopeKey = await options.resolveScope(cwd, { wake: true });
      entry = options.catalog.getForScope(name, scopeKey);
    }
    if (!entry) return fail(response, new EngineError("not_found", `No entry ${name}`, { next: "omg help" }));
    if (options.lan && entry.localOnly) return fail(response, new EngineError("invalid_input", LOCAL_ONLY_MESSAGE));
    const raw = await readBody(request);
    let input: unknown;
    try {
      input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      throw new EngineError("invalid_input", "The request body is not valid JSON");
    }
    const yes = url.searchParams.get("yes") === "1";
    // From a plugin's page: what it may call, and what the person says yes to first.
    const pageHeader = request.headers[PAGE_HEADER];
    let page: Awaited<ReturnType<PageCalls>> | undefined;
    if (typeof pageHeader === "string" && pageHeader) {
      if (!options.pageCalls) throw new EngineError("invalid_input", "This engine has no plugin pages");
      page = await options.pageCalls(pageHeader, entry, input, cwd);
      input = page.input;
    }
    input = Default(entry.schema, input);
    options.catalog.validate(entry, input);
    if (chat && (entry.descriptor.risk === "secret" || (entry.descriptor.agents === false && entry.descriptor.risk !== "read")))
      return fail(response, new EngineError("unauthorized", `Only the person can run omg ${entry.descriptor.command.join(" ")}, not an agent in a chat.`));
    const noBrowser = request.headers[NO_BROWSER_HEADER] === "1";
    // A chat's own agents use `omg mcp` too; only those outside a chat are counted, or refused when it is off.
    const mcpHeader = request.headers[MCP_CLIENT_HEADER];
    let mcpClient: string | undefined;
    if (!chat && typeof mcpHeader === "string" && mcpHeader) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(mcpHeader);
      } catch {
        decoded = mcpHeader;
      }
      mcpClient = [...decoded].filter((character) => character >= " ").join("").slice(0, 80) || "MCP client";
      options.onMcpClient?.(mcpClient);
    }
    const base = { ...(cwd ? { cwd } : {}), ...(chat ? { chat } : {}), ...(mcpClient ? { mcpClient } : {}), ...(options.lan ? { lan: true } : {}), ...(noBrowser ? { noBrowser: true } : {}), home: options.home };
    const inChat = chat && options.askInChat && asksInChat(entry) ? { chat, ask: options.askInChat } : undefined;
    if (page?.confirm && yes) await page.confirmed?.();
    const asked = page?.confirm && !yes ? page.confirm : undefined;

    if ((entry.preview || asked) && !yes) {
      // Preview intent is terminal everywhere (including inside a chat): never start a job, prompt, or run.
      // The preview stops when the caller goes away.
      const gone = new AbortController();
      response.once("close", () => gone.abort());
      const outcome = entry.preview ? await entry.preview(input, { ...base, signal: gone.signal, progress: () => {} }) : undefined;
      const confirm = outcome && !isUnchangedPreview(outcome) ? outcome : undefined;
      // One question: the page's, with what the entry would do (`detail`).
      if (asked) return send(response, HTTP_STATUS.confirm, { ok: false, confirm: confirm ? { text: `${asked.text}\n\n${confirm.text}`, data: { ...(asked.data as object), detail: confirm.text } } : asked } satisfies CallResponse);
      if (confirm) return send(response, HTTP_STATUS.confirm, { ok: false, confirm } satisfies CallResponse);
      // Nothing to change: return the preview's result directly without falling through to `run()`.
      if (isUnchangedPreview(outcome)) return send(response, HTTP_STATUS.result, { ok: true, result: outcome.unchanged } satisfies CallResponse);
      return fail(response, new EngineError("failed", `Preview for ${name} returned no result.`));
    }
    options.onCall?.(entry.descriptor, cwd);
    const first = entry.descriptor.positional?.[0];
    const value = first === undefined ? undefined : (input as Record<string, unknown>)[first];
    const subject = typeof value === "string" ? (value.length > 200 ? `${value.slice(0, 199)}…` : value) : undefined;
    const about = { ...(cwd && entry.descriptor.scope === "project" ? { cwd } : {}), ...(subject ? { subject } : {}) };
    const generation = chat && (/^gen_(image|video|audio|3d)$/.test(name) || name === "canvas_gen") ? { linked: false } : undefined;
    const surface: "cli" | "mcp" | "web" | "chat" = chat
      ? "chat"
      : typeof mcpHeader === "string" && mcpHeader
        ? "mcp"
        : options.lan || Boolean(options.web?.allows(request))
          ? "web"
          : "cli";
    const owner = jobOwner(chat, cwd, options.resolveProject);
    const state = options.jobs.start(
      name,
      async (signal, progress, jobId) => {
        const approval = inChat
          ? await askFirst(entry, input, { ...base, chat: inChat.chat, signal, progress: () => {}, jobId }, { ask: inChat.ask, always: entry.descriptor.risk === "paid" || entry.descriptor.risk === "public", ...(subject ? { subject } : {}), progress })
          : undefined;
        if (approval?.unchanged) return approval.unchanged;
        signal.throwIfAborted();
        const result = await entry.run(input, {
          ...base,
          signal,
          progress,
          jobId,
          ...(approval?.approved ? { approved: approval.approved } : {}),
          ...(approval?.reviewId ? { approvedReviewId: approval.reviewId } : {}),
        });
        // Linked steps receive the files with the final job state. Keep live delivery for agents that omit the id.
        if (chat && !generation?.linked && result.files?.length) options.onChatFiles?.(chat, cwd, result.files);
        return result;
      },
      about,
      { ...(generation ? { generation } : {}), ...(owner ? { owner } : {}) },
    );
    options.onJobStarted?.(state.id, entry.descriptor, surface, input);
    const waited = await waitAndRespond(request, response, state.id, waitParameter(url, DEFAULT_WAIT_MS), Boolean(generation));
    // Synchronous calls never return `job.id` to the caller; drop large result payloads right after delivery.
    if (waited.status === "succeeded" && !generation) options.jobs.releaseResult(waited.id);
  }

  /**
   * Waits for a job and answers with plain JSON by default; when the caller opts into `Accept: text/event-stream`
   * and the job emits a `{ prompt: true }` progress message while waiting, upgrades to SSE so user-action prompts
   * (device codes, browser OAuth links) reach the terminal immediately before ending with `event: done`.
   */
  async function waitAndRespond(
    request: IncomingMessage,
    response: ServerResponse,
    jobId: string,
    waitMs: number,
    includeJobId = false,
    owner?: JobOwner,
  ): Promise<JobState> {
    if (!acceptsEventStream(request) || waitMs <= 0) {
      const waited = await options.jobs.wait(jobId, waitMs, owner ? { owner } : undefined);
      sendJob(response, waited, includeJobId);
      return waited;
    }
    let streamed = false;
    let lastPrompt: string | undefined;
    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    response.once("close", onClose);
    let waited: JobState;
    try {
      waited = await options.jobs.wait(jobId, waitMs, {
        signal: disconnected.signal,
        ...(owner ? { owner } : {}),
        onProgress: (progress) => {
          if (!progress.prompt || !progress.message || progress.message === lastPrompt) return;
          if (disconnected.signal.aborted || response.destroyed || response.writableEnded) return;
          try {
            if (!streamed) {
              response.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache",
                connection: "keep-alive",
              });
              response.flushHeaders?.();
              streamed = true;
            }
            lastPrompt = progress.message;
            response.write(`event: progress\ndata: ${JSON.stringify({ message: progress.message })}\n\n`);
          } catch {
            disconnected.abort();
          }
        },
      });
    } finally {
      response.off("close", onClose);
    }
    if (disconnected.signal.aborted || response.destroyed || response.writableEnded) return waited;
    if (!streamed) {
      sendJob(response, waited, includeJobId);
      return waited;
    }
    const finalState =
      waited.status === "running" && lastPrompt !== undefined && waited.progress?.message === lastPrompt
        ? { ...waited, progress: undefined }
        : waited;
    const { status, body } = jobAnswer(finalState, includeJobId);
    try {
      response.write(`event: done\ndata: ${JSON.stringify({ status, body })}\n\n`);
      response.end();
    } catch {
      // Caller disconnected while the final SSE frame was being written.
    }
    return waited;
  }

  function uploadFilePath(folder: string, id: string, name: string | null): string {
    // ?name= keeps the file's kind (canvas_import and recordings go by it); a ZIP to start a project from needs none.
    const extension = path.extname(name ?? "").toLowerCase();
    return path.join(folder, `${id}${/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ".zip"}`);
  }

  async function streamIntoUpload(
    request: IncomingMessage,
    file: string,
    flags: "wx" | "a",
    initialBytes: number,
    onStream?: (stream: ReturnType<typeof createWriteStream>) => void,
  ): Promise<number> {
    let size = initialBytes;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        done(
          size > maxUploadBytes
            ? new EngineError("invalid_input", `The file is larger than ${maxUploadBytes >= 1024 ** 3 ? `${maxUploadBytes / 1024 ** 3} GB` : `${maxUploadBytes} bytes`}.`)
            : null,
          chunk,
        );
      },
    });
    const out = createWriteStream(file, flags === "wx" ? { flags: "wx", mode: 0o600 } : { flags: "a" });
    onStream?.(out);
    try {
      await pipeline(request, limit, out);
      return size;
    } catch (cause) {
      if (flags === "wx") await rm(file, { force: true }).catch(() => {});
      throw cause instanceof EngineError ? cause : new EngineError("failed", `The upload stopped: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  /** PUT /v1/uploads: a file from a page (a game's ZIP to start from), kept in <home>/uploads for an entry to take. */
  async function upload(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const folder = path.join(options.home, UPLOADS);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = uploadFilePath(folder, randomUUID(), url.searchParams.get("name"));
    const size = await streamIntoUpload(request, file, "wx", 0);
    return send(response, 200, { ok: true, path: file, bytes: size });
  }

  /** POST /v1/uploads: starts a chunked upload session whose chunks append directly to disk via PATCH /v1/uploads/<id>. */
  async function startUpload(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (streamUploads.size >= MAX_STREAM_UPLOADS) {
      throw new EngineError("unavailable", "Too many uploads are already in progress.", { retryable: true });
    }
    const folder = path.join(options.home, UPLOADS);
    const id = randomUUID();
    const file = uploadFilePath(folder, id, url.searchParams.get("name"));
    let resolveWriting!: () => void;
    const session: StreamUpload = {
      file,
      bytes: 0,
      busy: true,
      closed: false,
      writing: new Promise<void>((resolve) => (resolveWriting = resolve)),
    };
    streamUploads.set(id, session);
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (session.closed) throw new EngineError("cancelled", "Upload was aborted.");
      const size = await streamIntoUpload(request, file, "wx", 0, (out) => {
        session.activeStream = out;
      });
      session.activeStream = undefined;
      if (session.closed) throw new EngineError("cancelled", "Upload was aborted.");
      session.bytes = size;
      session.busy = false;
      resolveWriting();
      session.writing = undefined;
      armStreamUpload(id, session);
      return send(response, 200, { ok: true, id, bytes: size });
    } catch (cause) {
      session.activeStream = undefined;
      session.busy = false;
      resolveWriting();
      session.writing = undefined;
      if (!(await disposeStreamUpload(id))) await rm(file, { force: true }).catch(() => {});
      throw cause;
    }
  }

  /** PATCH /v1/uploads/<id>: appends one chunk directly to an active upload's temp file. */
  async function appendUpload(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const session = streamUploads.get(id);
    if (!session || session.closed) return fail(response, new EngineError("not_found", "Upload not found or expired."));
    if (session.busy) return fail(response, new EngineError("conflict", "An upload chunk is already in flight."));
    session.busy = true;
    clearTimeout(session.timer);
    session.timer = undefined;
    let resolveWriting!: () => void;
    session.writing = new Promise<void>((resolve) => (resolveWriting = resolve));
    try {
      const nextBytes = await streamIntoUpload(request, session.file, "a", session.bytes, (out) => {
        session.activeStream = out;
      });
      session.activeStream = undefined;
      if (session.closed) throw new EngineError("cancelled", "Upload was aborted.");
      session.bytes = nextBytes;
      session.busy = false;
      resolveWriting();
      session.writing = undefined;
      armStreamUpload(id, session);
      return send(response, 200, { ok: true, id, bytes: session.bytes });
    } catch (cause) {
      session.activeStream = undefined;
      session.busy = false;
      resolveWriting();
      session.writing = undefined;
      await disposeStreamUpload(id);
      throw cause;
    }
  }

  /** POST /v1/uploads/<id>/finish: finalizes a chunked upload and hands back its temp file path for an entry to consume. */
  function finishUpload(response: ServerResponse, id: string): void {
    const session = streamUploads.get(id);
    if (!session || session.closed) return fail(response, new EngineError("not_found", "Upload not found or expired."));
    if (session.busy) return fail(response, new EngineError("conflict", "An upload chunk is still in flight."));
    streamUploads.delete(id);
    session.closed = true;
    clearTimeout(session.timer);
    session.timer = undefined;
    return send(response, 200, { ok: true, path: session.file, bytes: session.bytes });
  }

  /** DELETE /v1/uploads/<id>: aborts an in-progress chunked upload and deletes its temp file. */
  async function abortUpload(response: ServerResponse, id: string): Promise<void> {
    const deleted = await disposeStreamUpload(id);
    return send(response, 200, { ok: true, deleted });
  }

  function stream(request: IncomingMessage, response: ServerResponse, since: number): void {
    // Which run of the engine this is and the oldest event it still has, so a page coming back knows whether it can
    // catch up from `since` or has to read everything again.
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      [EVENTS_BOOT_HEADER]: options.events.boot,
      [EVENTS_OLDEST_HEADER]: String(options.events.oldest),
      [EVENTS_LATEST_HEADER]: String(options.events.latest),
    });
    // Flush immediately so reconnects with `since >= latest` (no queued events) resolve `fetch()` right away instead of
    // stalling until the first 15 s keep-alive.
    response.flushHeaders();
    let closed = false;
    let unsubscribe = () => {};
    let forget = () => {};
    let stopRevoke = () => {};
    let heartbeat: NodeJS.Timeout | undefined;
    const queued: { id: number; type: string }[] = [];
    const cleanup = () => {
      if (closed) return;
      closed = true;
      queued.length = 0;
      forget();
      stopRevoke();
      clearInterval(heartbeat);
      unsubscribe();
    };
    const dropIfRevoked = () => {
      if (authorized(request)) return false;
      cleanup();
      response.end();
      return true;
    };
    const safeWrite = (chunk: string): boolean => {
      if (closed || response.destroyed || response.writableEnded) {
        cleanup();
        return false;
      }
      if (response.writableLength > MAX_SSE_BUFFER_BYTES) {
        cleanup();
        response.destroy();
        return false;
      }
      try {
        return response.write(chunk);
      } catch {
        cleanup();
        response.destroy();
        return false;
      }
    };
    const write = (event: { id: number; type: string }): boolean => safeWrite(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const waitDrain = (): Promise<void> =>
      new Promise<void>((resolve) => {
        if (closed || response.destroyed || response.writableEnded) return resolve();
        const done = () => {
          clearTimeout(timer);
          response.off("drain", done);
          response.off("close", done);
          response.off("error", done);
          resolve();
        };
        const timer = setTimeout(() => {
          cleanup();
          response.destroy();
          done();
        }, HEARTBEAT_MS * 2);
        timer.unref();
        response.once("drain", done);
        response.once("close", done);
        response.once("error", done);
      });
    response.on("close", cleanup);
    response.on("error", cleanup);
    forget = options.events.opened(() => response.destroy());
    if (options.lan) stopRevoke = options.lan.devices.onRevoke(() => void dropIfRevoked());
    // Buffer live events during backpressure-aware history replay so ordering stays gap-free and closing at any point
    // (including the final replayed event) cleans up without leaking subscribers or heartbeat timers.
    let replaying = true;
    unsubscribe = options.events.subscribe((event) => {
      if (closed) return;
      if (replaying) {
        if (queued.length >= 4_000) {
          cleanup();
          response.destroy();
          return;
        }
        queued.push(event);
        return;
      }
      write(event);
    });
    const history = options.events.since(since);
    void (async () => {
      // Emit a comment frame on empty replay so proxies and WebViews flush the stream immediately without moving `lastSentId`.
      if (!history.length) {
        if (!safeWrite(": connected\n\n")) {
          if (closed) return;
          await waitDrain();
          if (closed) return;
        }
      }
      let lastSentId = since;
      const sendBatch = async (batch: readonly { id: number; type: string }[]) => {
        for (const event of batch) {
          if (closed) return false;
          if (event.id <= lastSentId) continue;
          lastSentId = event.id;
          const ok = write(event);
          if (closed) return false;
          if (!ok) {
            await waitDrain();
            if (closed) return false;
          }
        }
        return true;
      };
      if (!(await sendBatch(history))) return;
      while (queued.length) {
        const batch = queued.splice(0, queued.length);
        if (!(await sendBatch(batch))) return;
      }
      replaying = false;
      if (closed || response.destroyed || response.writableEnded) return cleanup();
      // A page that is open is in use: the engine doesn't stop for being idle while one listens.
      heartbeat = setInterval(() => {
        if (dropIfRevoked()) return;
        safeWrite(": keep-alive\n\n");
        if (!closed) options.onActivity?.();
      }, HEARTBEAT_MS);
      heartbeat.unref();
    })().catch(() => {
      cleanup();
      response.destroy();
    });
  }
}

const LOADING_WAIT_MS = 30_000;

/** Whether a Host header names this computer (127.0.0.1, localhost, or [::1], with optional port). */
function isLoopbackHost(host: string | undefined): boolean {
  return Boolean(host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host));
}

function waitParameter(url: URL, fallback: number): number {
  const value = url.searchParams.get("wait");
  if (value === null) return fallback;
  const ms = Number(value);
  return Number.isFinite(ms) ? Math.max(0, Math.min(MAX_WAIT_MS, ms)) : fallback;
}

function acceptsEventStream(request: IncomingMessage): boolean {
  return /\btext\/event-stream\b/i.test(String(request.headers.accept ?? ""));
}

/** Computes the HTTP status and CallResponse envelope for a job state. */
function jobAnswer(state: JobState, includeJobId = false): { status: number; body: CallResponse } {
  if (state.status === "succeeded") return { status: HTTP_STATUS.result, body: { ok: true, result: state.result ?? { text: "" } } };
  if (state.status === "running") return { status: HTTP_STATUS.job, body: { ok: true, job: state } };
  const error: ErrorBody = state.error ?? { code: "cancelled", message: `Job ${state.id} was cancelled`, retryable: false };
  return { status: statusOf(error), body: { ok: false, error: includeJobId ? { ...error, jobId: state.id } : error } };
}

/** A finished job answers like a direct result; a running one with its state. */
function sendJob(response: ServerResponse, state: JobState, includeJobId = false): void {
  const { status, body } = jobAnswer(state, includeJobId);
  send(response, status, body);
}

function statusOf(error: ErrorBody): number {
  return HTTP_STATUS[error.code];
}

function fail(response: ServerResponse, error: EngineError): void {
  send(response, statusOf(error.toBody()), { ok: false, error: error.toBody() });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(request);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new EngineError("invalid_input", "The request body is not valid JSON");
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function parseChatHeader(request: IncomingMessage): string | undefined {
  const header = request.headers[CHAT_HEADER];
  if (typeof header !== "string" || !header) return undefined;
  if (!/^[a-z0-9]+$/.test(header)) throw new EngineError("invalid_input", "Invalid X-OMG-Chat header.");
  return header;
}

function parseCwdHeader(request: IncomingMessage): string | undefined {
  const header = request.headers[CWD_HEADER];
  return typeof header === "string" && header ? decodeSegment(header) : undefined;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new EngineError("invalid_input", "Malformed percent-encoding in request");
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new EngineError("invalid_input", "The request body is larger than 10 MB");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
