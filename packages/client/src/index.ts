// The engine client for any JavaScript frontend: web UI, MCP adapter, scripts.
// Browser-safe; `@omg/client/node` adds finding the local engine.
import {
  CWD_HEADER,
  EVENTS_BOOT_HEADER,
  EVENTS_LATEST_HEADER,
  EVENTS_OLDEST_HEADER,
  PAGE_HEADER,
  WEB_HEADER,
  type CallResponse,
  type CallResult,
  type Catalog,
  type ConfirmBody,
  type EngineEvent,
  type ErrorBody,
  type JobState,
} from "@omg/protocol";

export interface ClientOptions {
  /** The engine's address; "" for the page the engine served. */
  url: string;
  /** The engine token; leave out in a signed-in browser, which uses its cookie. */
  token?: string;
  /** Sent with every call, so project entries know which project you mean. */
  cwd?: string;
  fetch?: typeof fetch;
}

export interface CallOptions {
  /** How long the engine holds the call before answering with a running job, in ms. */
  wait?: number;
  /** Do public actions instead of previewing them. */
  yes?: boolean;
  /** The plugin page it comes from (`<plugin>/<page>`), held to what that plugin may call. */
  page?: string;
  signal?: AbortSignal;
}

/** An engine error, or a preview that needs `yes`. */
export class EngineCallError extends Error {
  readonly body: ErrorBody;

  constructor(body: ErrorBody) {
    super(body.message);
    this.name = "EngineCallError";
    this.body = body;
  }
}

export class ConfirmRequired extends Error {
  readonly confirm: ConfirmBody;

  constructor(confirm: ConfirmBody) {
    super(confirm.text);
    this.name = "ConfirmRequired";
    this.confirm = confirm;
  }
}

export class EngineClient {
  readonly url: string;
  readonly #token: string | undefined;
  readonly #cwd: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions) {
    this.url = options.url.replace(/\/$/, "");
    this.#token = options.token;
    this.#cwd = options.cwd;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async #request<T>(method: string, pathname: string, body?: unknown, signal?: AbortSignal, more: Record<string, string> = {}): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json", ...this.#auth(), ...more };
    if (this.#cwd) headers[CWD_HEADER] = encodeURIComponent(this.#cwd);
    const response = await this.#fetch(`${this.url}${pathname}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
    return (await response.json()) as T;
  }

  #auth(): Record<string, string> {
    return this.#token ? { authorization: `Bearer ${this.#token}` } : { [WEB_HEADER]: "1" };
  }

  async health(): Promise<boolean> {
    try {
      return (await this.#fetch(`${this.url}/v1/health`)).ok;
    } catch {
      return false;
    }
  }

  async catalog(options?: { scope?: "project" }): Promise<Catalog> {
    const query = options?.scope === "project" ? "?scope=project" : "";
    return this.#request<Catalog>("GET", `/v1/catalog${query}`);
  }

  /** One call; the answer may be a result, a running job, a preview or an error. */
  async call(entry: string, input: unknown = {}, options: CallOptions = {}): Promise<CallResponse> {
    const query = new URLSearchParams();
    if (options.wait !== undefined) query.set("wait", String(options.wait));
    if (options.yes) query.set("yes", "1");
    return this.#request("POST", `/v1/call/${encodeURIComponent(entry)}?${query}`, input, options.signal, options.page ? { [PAGE_HEADER]: options.page } : {});
  }

  async job(id: string, wait = 0, signal?: AbortSignal): Promise<CallResponse> {
    return this.#request("GET", `/v1/jobs/${encodeURIComponent(id)}?wait=${wait}`, undefined, signal);
  }

  async cancel(id: string): Promise<CallResponse> {
    return this.#request("POST", `/v1/jobs/${encodeURIComponent(id)}/cancel`, {});
  }

  /**
   * Calls an entry and waits for its result, however long the job takes; `wait` only shapes the first request.
   * `onProgress` hears the job while it runs, every second.
   */
  async run(entry: string, input: unknown = {}, options: CallOptions & { onProgress?: (job: JobState) => void } = {}): Promise<CallResult> {
    let response = await this.call(entry, input, options);
    for (;;) {
      if ("result" in response) return response.result;
      if ("error" in response) throw new EngineCallError(response.error);
      if ("confirm" in response) throw new ConfirmRequired(response.confirm);
      options.onProgress?.(response.job);
      response = await this.job(response.job.id, options.onProgress ? 1_000 : 30_000, options.signal);
    }
  }

  /**
   * Engine events as they happen, from `since` on. Ends when `signal` aborts, when the engine goes, or, with `stallMs`,
   * when nothing (not even the engine's keep-alive, every 15 s) came for that long: a connection a sleep or the network
   * dropped without saying. `onOpen` gets this run of the engine and the oldest event it still keeps, before any event.
   */
  async *events(options: { since?: number; signal?: AbortSignal; stallMs?: number; onOpen?: (stream: EventStreamInfo) => void } = {}): AsyncGenerator<EngineEvent> {
    if (options.signal?.aborted) return;
    const stop = new AbortController();
    const forward = () => stop.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", forward, { once: true });
    let stalled = false;
    let stall: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const armStall = () => {
      if (!options.stallMs) return;
      clearTimeout(stall);
      stall = setTimeout(() => {
        stalled = true;
        stop.abort();
        void reader?.cancel().catch(() => {});
      }, options.stallMs);
    };
    try {
      // Bound the initial handshake too: a half-open connection or frozen server after sleep can otherwise hang forever.
      armStall();
      const response = await this.#fetch(`${this.url}/v1/events?since=${options.since ?? 0}`, {
        headers: { ...this.#auth(), accept: "text/event-stream" },
        signal: stop.signal,
      });
      clearTimeout(stall);
      if (!response.ok || !response.body) {
        const payload = (await response.json().catch(() => undefined)) as { error?: ErrorBody } | undefined;
        if (payload?.error) throw new EngineCallError(payload.error);
        throw new EngineCallError({
          code: response.status === 401 ? "unauthorized" : "failed",
          message: `Event stream failed with HTTP ${response.status}`,
          retryable: response.status !== 401,
        });
      }
      options.onOpen?.({
        boot: response.headers.get(EVENTS_BOOT_HEADER) ?? "",
        oldest: Number(response.headers.get(EVENTS_OLDEST_HEADER) ?? 1) || 1,
        latest: Number(response.headers.get(EVENTS_LATEST_HEADER) ?? 0) || 0,
      });
      if (stop.signal.aborted) return;
      // Read raw bytes directly (not pipeThrough) and abort the fetch on stall or exit: WebKit can keep an
      // HTTP/1.1 connection open after reader.cancel() alone, filling its 6-per-origin connection pool.
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        armStall();
        const { value, done } = await reader.read();
        clearTimeout(stall);
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6))
            .join("\n");
          if (data) yield JSON.parse(data) as EngineEvent;
        }
      }
    } catch (cause) {
      if (stalled || options.signal?.aborted) return;
      throw cause;
    } finally {
      clearTimeout(stall);
      options.signal?.removeEventListener("abort", forward);
      stop.abort();
      void reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }
}

/** What an event stream says when it opens. */
export interface EventStreamInfo {
  /** This run of the engine; the next one starts its event ids at 1 again. */
  boot: string;
  /** The oldest event id the engine still keeps. */
  oldest: number;
  /** The latest event id already published when the stream opened (0 when none or unsupported). */
  latest: number;
}
