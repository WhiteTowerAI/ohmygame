// Testing MCP connections (`omg mcp-server test`) and OAuth 2.1 authorization for remote HTTP MCP servers
// (`omg mcp-server auth` / `auth-complete`). Both reuse the engine's proxy (`netFetch`) and process helper.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { EngineError } from "../core/errors.ts";
import { listenHttp } from "../core/listen.ts";
import { netFetch } from "../core/network.ts";
import { killProcessTree, spawnProgram } from "../core/process.ts";
import { ENGINE_VERSION } from "../core/version.ts";
import type { McpForAgent } from "./module.ts";

const TIMEOUT_MS = 15_000;
const AUTH_TTL_MS = 10 * 60_000;
const PROTOCOL_VERSION = "2025-03-26";
const INIT_PARAMS = { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "ohmygame", version: ENGINE_VERSION } };
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface McpProbeResult {
  status: "connected" | "needs_auth" | "failed";
  toolCount: number;
  tools?: string[];
  error?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Removes any configured secret values (and trims length) before returning diagnostic text. */
function redactSecrets(text: string, secrets: readonly string[]): string {
  let clean = text.replace(/\r?\n+/g, " ").trim();
  for (const secret of secrets) {
    if (secret && secret.length >= 4) clean = clean.split(secret).join("***");
  }
  return clean.slice(0, 240);
}

/** Parses one JSON-RPC message (object) and returns result/error if it matches `id`. */
function parseRpcMessage(raw: string, id?: number): { result?: Record<string, unknown>; error?: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (id !== undefined && parsed.id !== id) return undefined;
  if (isRecord(parsed.error)) return { error: String(parsed.error.message ?? "MCP error") };
  if (isRecord(parsed.result)) return { result: parsed.result };
  return undefined;
}

/** Extracts the JSON-RPC response matching `id` from JSON or SSE text. */
function parseRpc(body: string, id?: number): { result?: Record<string, unknown>; error?: string } | undefined {
  const direct = parseRpcMessage(body, id);
  if (direct) return direct;
  for (const event of body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n\n")) {
    const data = event
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    const found = parseRpcMessage(data, id);
    if (found) return found;
  }
  return undefined;
}

/** Reads an SSE stream until the matching JSON-RPC response arrives, then cancels the stream. */
async function readRpcResponse(response: Response, id?: number): Promise<{ result?: Record<string, unknown>; error?: string } | undefined> {
  if (id === undefined) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !response.body) {
    const text = await response.text();
    return parseRpc(text, id);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done }).replace(/\r\n?/g, "\n");
      for (let sep = buffer.indexOf("\n\n"); sep >= 0; sep = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        const found = parseRpcMessage(data, id);
        if (found) {
          await reader.cancel().catch(() => {});
          return found;
        }
      }
      if (done) break;
    }
    return parseRpc(buffer, id);
  } finally {
    reader.releaseLock();
  }
}

/** Same-origin-only fetch for credential-bearing MCP requests (refuses cross-origin redirects). */
async function fetchSameOrigin(url: string, init: RequestInit): Promise<Response> {
  const origin = new URL(url).origin;
  let current = url;
  for (let hops = 0; hops < 5; hops++) {
    const response = await netFetch(current, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    const next = new URL(location, current);
    await response.body?.cancel().catch(() => {});
    if (next.origin !== origin) {
      throw new Error(`Refused cross-origin redirect to ${next.origin}.`);
    }
    current = next.toString();
  }
  throw new Error("Too many redirects.");
}

/** Tests an MCP server (HTTP or stdio) by running `initialize` and `tools/list`. */
export async function probeMcpServer(server: McpForAgent, signal: AbortSignal): Promise<McpProbeResult> {
  if (server.url) return probeHttp(server.url, server.headers, signal);
  if (server.command) return probeStdio(server.command, server.args ?? [], server.env, signal);
  return { status: "failed", toolCount: 0, error: "Connection has neither command nor URL." };
}

async function probeHttp(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<McpProbeResult> {
  const combined = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const secrets = Object.values(headers).filter(Boolean);
  let sessionId: string | undefined;
  let protocolVersion = PROTOCOL_VERSION;
  const call = async (method: string, params: Record<string, unknown>, id?: number): Promise<{ response: Response; parsed?: { result?: Record<string, unknown>; error?: string } }> => {
    const response = await fetchSameOrigin(url, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": protocolVersion,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        ...headers,
      },
      body: JSON.stringify(id === undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params }),
      signal: combined,
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { response };
    }
    const parsed = await readRpcResponse(response, id);
    return { response, parsed };
  };
  try {
    const init = await call("initialize", INIT_PARAMS, 1);
    if (init.response.status === 401 || (init.response.status === 403 && init.response.headers.get("www-authenticate"))) {
      return { status: "needs_auth", toolCount: 0, error: `HTTP ${init.response.status}` };
    }
    if (!init.response.ok) return { status: "failed", toolCount: 0, error: `HTTP ${init.response.status}` };
    if (init.parsed?.error) return { status: "failed", toolCount: 0, error: redactSecrets(init.parsed.error, secrets) };
    if (!init.parsed?.result) return { status: "failed", toolCount: 0, error: "Response is not MCP JSON-RPC." };
    if (typeof init.parsed.result.protocolVersion === "string" && init.parsed.result.protocolVersion) {
      protocolVersion = init.parsed.result.protocolVersion;
    }
    await call("notifications/initialized", {}).catch(() => {});
    const tools: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const listed = await call("tools/list", cursor ? { cursor } : {}, 2 + page);
      if (listed.response.status === 401) return { status: "needs_auth", toolCount: 0, error: "HTTP 401" };
      if (!listed.response.ok) return { status: "failed", toolCount: 0, error: `HTTP ${listed.response.status}` };
      if (listed.parsed?.error) return { status: "failed", toolCount: 0, error: redactSecrets(listed.parsed.error, secrets) };
      if (!Array.isArray(listed.parsed?.result?.tools)) return { status: "failed", toolCount: 0, error: "tools/list did not return a valid MCP tool list." };
      for (const item of listed.parsed.result.tools) if (isRecord(item) && typeof item.name === "string") tools.push(item.name);
      const next = typeof listed.parsed.result.nextCursor === "string" ? listed.parsed.result.nextCursor : undefined;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return { status: "connected", toolCount: tools.length, tools: tools.slice(0, 50) };
  } catch (cause) {
    const raw = cause instanceof Error ? (cause.name === "TimeoutError" ? "Timed out after 15 s." : cause.message) : String(cause);
    return { status: "failed", toolCount: 0, error: redactSecrets(raw, secrets) };
  }
}

async function probeStdio(command: string, args: string[], env: Record<string, string>, signal: AbortSignal): Promise<McpProbeResult> {
  const secrets = Object.values(env).filter(Boolean);
  const detached = process.platform !== "win32";
  const child = spawnProgram(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], detached });
  let buffer = "";
  let ended: Error | undefined;
  const waiters = new Map<number, { resolve: (value: { result?: Record<string, unknown>; error?: string }) => void; reject: (cause: Error) => void }>();
  const failAll = (cause: Error) => {
    if (!ended) ended = cause;
    for (const waiter of waiters.values()) waiter.reject(ended);
    waiters.clear();
  };
  child.stdin?.on("error", () => {
    // Child closed stdin early; exit/error handler reports the failure without crashing the engine.
  });
  child.stderr?.resume();
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number" && waiters.has(msg.id)) {
          const waiter = waiters.get(msg.id)!;
          waiters.delete(msg.id);
          if (isRecord(msg.error)) waiter.resolve({ error: String(msg.error.message ?? "MCP error") });
          else if (isRecord(msg.result)) waiter.resolve({ result: msg.result });
          else waiter.resolve({ error: "Invalid MCP response." });
        }
      } catch {
        // Ignore non-JSON log lines on stdout.
      }
    }
  });
  const onExit = (code: number | null, sig: NodeJS.Signals | null) =>
    failAll(new Error(sig ? `Process exited with signal ${sig}.` : `Process exited with code ${code ?? 1}.`));
  child.once("error", (cause) => failAll(cause));
  child.once("exit", onExit);
  child.once("close", onExit);

  const ask = (id: number, method: string, params: Record<string, unknown>): Promise<{ result?: Record<string, unknown>; error?: string }> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted."));
      if (ended) return reject(ended);
      if (child.exitCode !== null || child.signalCode !== null) {
        return reject(new Error(child.signalCode ? `Process exited with signal ${child.signalCode}.` : `Process exited with code ${child.exitCode ?? 1}.`));
      }
      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return reject(new Error("Process stdin is closed."));
      }
      const timer = setTimeout(() => {
        waiters.delete(id);
        signal.removeEventListener("abort", onAbort);
        reject(new Error("Timed out after 15 s."));
      }, TIMEOUT_MS);
      timer.unref();
      const onAbort = () => {
        clearTimeout(timer);
        waiters.delete(id);
        reject(new Error("Aborted."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (cause) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          reject(cause);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const init = await ask(1, "initialize", INIT_PARAMS);
    if (init.error) return { status: "failed", toolCount: 0, error: redactSecrets(init.error, secrets) };
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    const listed = await ask(2, "tools/list", {});
    if (listed.error) return { status: "failed", toolCount: 0, error: redactSecrets(listed.error, secrets) };
    if (!Array.isArray(listed.result?.tools)) return { status: "failed", toolCount: 0, error: "tools/list did not return a valid MCP tool list." };
    const tools = listed.result.tools.flatMap((item) => (isRecord(item) && typeof item.name === "string" ? [item.name] : []));
    return { status: "connected", toolCount: tools.length, tools: tools.slice(0, 50) };
  } catch (cause) {
    return { status: "failed", toolCount: 0, error: redactSecrets(cause instanceof Error ? cause.message : String(cause), secrets) };
  } finally {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    await killProcessTree(child, { detached, graceMs: 1_500 }).catch(() => {});
  }
}

interface PendingAuth {
  id: string;
  name: string;
  url: string;
  resource: string;
  state: string;
  verifier: string;
  clientId: string;
  tokenEndpoint: string;
  redirectUri: string;
  server: Server;
  timer: NodeJS.Timeout;
  abort: AbortController;
  completed?: boolean;
  exchanging?: boolean;
  exchangePromise?: Promise<void>;
  error?: string;
  onAuthorized: (accessToken: string) => void;
}

const b64url = (bytes: Buffer) => bytes.toString("base64url");

/** Allows HTTPS anywhere, and plain HTTP only for loopback addresses; refuses embedded credentials. */
function isSafeOAuthUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return true;
    return false;
  } catch {
    return false;
  }
}

/** Canonical MCP resource URI (without fragment) per RFC 8707 / MCP authorization spec. */
function canonicalResource(mcpUrl: string): string {
  const parsed = new URL(mcpUrl);
  parsed.hash = "";
  return parsed.toString();
}

async function fetchJson(url: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  if (!isSafeOAuthUrl(url)) return undefined;
  try {
    const response = await netFetch(url, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    if (!response.ok) return undefined;
    const data = await response.json();
    return isRecord(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Discovers OAuth 2.1 endpoints for an HTTP MCP server (RFC 9728 protected resource → RFC 8414 auth server). */
async function discoverOAuth(
  mcpUrl: string,
  signal: AbortSignal,
): Promise<{ authorizationEndpoint: string; tokenEndpoint: string; registrationEndpoint?: string; scope?: string; resource: string }> {
  if (!isSafeOAuthUrl(mcpUrl)) {
    throw new EngineError("invalid_input", "OAuth authorization requires an https:// MCP server URL (or http:// on localhost).");
  }
  const parsed = new URL(mcpUrl);
  let resource = canonicalResource(mcpUrl);
  let resourceMetadataUrl: string | undefined;
  let scope: string | undefined;
  try {
    const probe = await fetchSameOrigin(mcpUrl, {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INIT_PARAMS }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    const www = probe.headers.get("www-authenticate") ?? "";
    const metaMatch = www.match(/resource_metadata="([^"]+)"/i);
    if (metaMatch?.[1] && isSafeOAuthUrl(metaMatch[1])) resourceMetadataUrl = metaMatch[1];
    const scopeMatch = www.match(/scope="([^"]+)"/i);
    if (scopeMatch?.[1]) scope = scopeMatch[1];
    await probe.body?.cancel().catch(() => {});
  } catch {
    // Continue to well-known discovery.
  }

  const protectedCandidates = [
    ...(resourceMetadataUrl ? [resourceMetadataUrl] : []),
    `${parsed.origin}/.well-known/oauth-protected-resource${parsed.pathname === "/" ? "" : parsed.pathname}`,
    `${parsed.origin}/.well-known/oauth-protected-resource`,
  ];
  let authServerOrigin = parsed.origin;
  for (const candidate of protectedCandidates) {
    const meta = await fetchJson(candidate, signal);
    if (!meta) continue;
    if (isSafeOAuthUrl(meta.resource)) resource = meta.resource;
    const authServer = Array.isArray(meta.authorization_servers) ? meta.authorization_servers.find(isSafeOAuthUrl) : undefined;
    if (authServer) authServerOrigin = authServer.replace(/\/+$/, "");
    if (!scope && Array.isArray(meta.scopes_supported)) {
      const scopes = meta.scopes_supported.filter((each): each is string => typeof each === "string" && each.length > 0);
      if (scopes.length) scope = scopes.join(" ");
    }
    break;
  }

  const authUrl = new URL(authServerOrigin);
  const authPath = authUrl.pathname.replace(/\/+$/, "");
  const serverCandidates = [
    ...(authPath ? [`${authUrl.origin}/.well-known/oauth-authorization-server${authPath}`] : []),
    `${authUrl.origin}/.well-known/oauth-authorization-server`,
    ...(authPath ? [`${authUrl.origin}/.well-known/openid-configuration${authPath}`] : []),
    `${authUrl.origin}/.well-known/openid-configuration`,
  ];
  for (const candidate of serverCandidates) {
    const meta = await fetchJson(candidate, signal);
    if (meta && isSafeOAuthUrl(meta.authorization_endpoint) && isSafeOAuthUrl(meta.token_endpoint)) {
      return {
        authorizationEndpoint: meta.authorization_endpoint,
        tokenEndpoint: meta.token_endpoint,
        ...(isSafeOAuthUrl(meta.registration_endpoint) ? { registrationEndpoint: meta.registration_endpoint } : {}),
        ...(scope ? { scope } : {}),
        resource,
      };
    }
  }
  throw new EngineError("failed", `Could not find OAuth metadata for ${parsed.origin}. Configure a static Authorization header instead.`);
}

async function exchangeCode(pending: PendingAuth, code: string, signal: AbortSignal): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: pending.redirectUri,
    client_id: pending.clientId,
    code_verifier: pending.verifier,
    resource: pending.resource,
  });
  const response = await netFetch(pending.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    redirect: "error",
    signal: AbortSignal.any([signal, pending.abort.signal, AbortSignal.timeout(15_000)]),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof payload.access_token !== "string" || !payload.access_token) {
    const detail = typeof payload.error_description === "string" ? payload.error_description : typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
    throw new EngineError("failed", `OAuth token exchange failed: ${detail}`);
  }
  return payload.access_token;
}

/** Manages in-flight OAuth 2.1 PKCE authorizations for HTTP MCP connections. */
export class McpOAuth {
  readonly #pending = new Map<string, PendingAuth>();
  readonly #gen = new Map<string, number>();
  #stopped = false;

  #bump(name: string): number {
    const next = (this.#gen.get(name) ?? 0) + 1;
    this.#gen.set(name, next);
    return next;
  }

  #drop(name: string, expectedId?: string): void {
    const old = this.#pending.get(name);
    if (!old) return;
    if (expectedId && old.id !== expectedId) return;
    clearTimeout(old.timer);
    old.abort.abort();
    old.server.close();
    this.#pending.delete(name);
  }

  cancel(name: string): void {
    this.#bump(name);
    this.#drop(name);
  }

  async start(name: string, url: string, onAuthorized: (accessToken: string) => void, signal: AbortSignal): Promise<{ authorizationUrl: string; redirectUri: string }> {
    if (this.#stopped) throw new EngineError("cancelled", "Authorization was cancelled.");
    const gen = this.#bump(name);
    this.#drop(name);
    const meta = await discoverOAuth(url, signal);
    if (this.#stopped || this.#gen.get(name) !== gen || signal.aborted) {
      throw new EngineError("cancelled", "Authorization was superseded or cancelled.");
    }
    const attemptId = randomBytes(12).toString("hex");
    const state = randomBytes(16).toString("hex");
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const abort = new AbortController();

    const server = createServer((req, res) => {
      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404);
        res.end();
        return;
      }
      const active = this.#pending.get(name);
      if (!active || active.id !== attemptId || active.abort.signal.aborted) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>OhMyGame</title><p>Authorization is no longer active. Return to OhMyGame and try again.</p>");
        return;
      }
      if (active.completed) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>OhMyGame</title><p>Authorization complete. You can close this tab and return to OhMyGame.</p>");
        return;
      }
      if (active.exchanging) {
        res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>OhMyGame</title><p>Authorization is already being completed. Return to OhMyGame.</p>");
        return;
      }
      const returnedState = reqUrl.searchParams.get("state");
      const code = reqUrl.searchParams.get("code");
      const error = reqUrl.searchParams.get("error_description") ?? reqUrl.searchParams.get("error");
      if (returnedState !== active.state) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>OhMyGame</title><p>Invalid authorization state. Return to OhMyGame and try again.</p>");
        return;
      }
      if (error || !code) {
        active.error = error ?? "Invalid OAuth callback.";
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>OhMyGame</title><p>Authorization failed. You can close this tab and try again in OhMyGame.</p>");
        return;
      }
      active.exchanging = true;
      active.exchangePromise = exchangeCode(active, code, active.abort.signal)
        .then((token) => {
          if (this.#pending.get(name) !== active || active.abort.signal.aborted) {
            res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<!doctype html><title>OhMyGame</title><p>Authorization was superseded or cancelled.</p>");
            return;
          }
          active.onAuthorized(token);
          active.completed = true;
          active.exchanging = false;
          active.exchangePromise = undefined;
          active.error = undefined;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><title>OhMyGame</title><p>Authorization complete. You can close this tab and return to OhMyGame.</p>");
          server.close();
        })
        .catch((cause) => {
          active.exchanging = false;
          active.exchangePromise = undefined;
          if (this.#pending.get(name) === active) active.error = cause instanceof Error ? cause.message : String(cause);
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><title>OhMyGame</title><p>Could not complete authorization. Return to OhMyGame for details.</p>");
        });
    });

    const port = await listenHttp(server, "127.0.0.1", 0);
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    let clientId = "ohmygame";
    try {
      if (this.#stopped || this.#gen.get(name) !== gen || signal.aborted) {
        throw new EngineError("cancelled", "Authorization was superseded or cancelled.");
      }
      if (meta.registrationEndpoint) {
        const reg = await netFetch(meta.registrationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            client_name: "OhMyGame",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        }).catch(() => undefined);
        if (reg?.ok) {
          const body = (await reg.json().catch(() => ({}))) as Record<string, unknown>;
          if (typeof body.client_id === "string" && body.client_id) clientId = body.client_id;
        }
      }
      if (this.#stopped || this.#gen.get(name) !== gen || signal.aborted) {
        throw new EngineError("cancelled", "Authorization was superseded or cancelled.");
      }
    } catch (cause) {
      server.close();
      throw cause;
    }

    const timer = setTimeout(() => this.#drop(name, attemptId), AUTH_TTL_MS);
    timer.unref();
    const pending: PendingAuth = {
      id: attemptId,
      name,
      url,
      resource: meta.resource,
      state,
      verifier,
      clientId,
      tokenEndpoint: meta.tokenEndpoint,
      redirectUri,
      server,
      timer,
      abort,
      onAuthorized,
    };
    this.#pending.set(name, pending);

    const auth = new URL(meta.authorizationEndpoint);
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("client_id", clientId);
    auth.searchParams.set("redirect_uri", redirectUri);
    auth.searchParams.set("code_challenge", challenge);
    auth.searchParams.set("code_challenge_method", "S256");
    auth.searchParams.set("state", state);
    auth.searchParams.set("resource", meta.resource);
    if (meta.scope) auth.searchParams.set("scope", meta.scope);
    return { authorizationUrl: auth.toString(), redirectUri };
  }

  async complete(name: string, callback: string | undefined, signal: AbortSignal): Promise<void> {
    const pending = this.#pending.get(name);
    if (!pending) throw new EngineError("invalid_input", "No pending authorization for this connection. Start authorization again.");
    if (pending.exchangePromise) {
      await raceAbort(pending.exchangePromise, signal);
    }
    if (pending.completed) {
      this.#drop(name, pending.id);
      return;
    }
    if (!callback?.trim()) {
      if (pending.error) throw new EngineError("failed", pending.error);
      throw new EngineError("invalid_input", "Waiting for browser authorization, or paste the callback URL.");
    }
    let parsed: URL;
    try {
      parsed = new URL(callback.trim());
    } catch {
      throw new EngineError("invalid_input", "Paste the full callback URL from your browser's address bar.");
    }
    const error = parsed.searchParams.get("error_description") ?? parsed.searchParams.get("error");
    if (error) throw new EngineError("failed", error);
    const code = parsed.searchParams.get("code");
    const state = parsed.searchParams.get("state");
    if (!code) throw new EngineError("invalid_input", "The callback URL has no authorization code.");
    if (state !== pending.state) throw new EngineError("invalid_input", "The callback state does not match. Start authorization again.");
    if (pending.exchanging) {
      if (pending.exchangePromise) await raceAbort(pending.exchangePromise, signal);
      if (pending.completed) {
        this.#drop(name, pending.id);
        return;
      }
      throw new EngineError("conflict", "Authorization is already being completed.");
    }
    pending.exchanging = true;
    let exchangeError: unknown;
    const work = (async () => {
      try {
        const token = await exchangeCode(pending, code, signal);
        if (this.#pending.get(name) !== pending || pending.abort.signal.aborted) {
          throw new EngineError("conflict", "Authorization was superseded or cancelled.");
        }
        pending.onAuthorized(token);
        pending.completed = true;
        pending.error = undefined;
        this.#drop(name, pending.id);
      } catch (cause) {
        exchangeError = cause;
        if (this.#pending.get(name) === pending) pending.error = cause instanceof Error ? cause.message : String(cause);
      } finally {
        pending.exchanging = false;
        pending.exchangePromise = undefined;
      }
    })();
    pending.exchangePromise = work;
    await work;
    if (exchangeError) throw exchangeError;
  }

  stop(): void {
    this.#stopped = true;
    for (const name of this.#pending.keys()) {
      this.#bump(name);
      this.#drop(name);
    }
  }
}

function raceAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new EngineError("cancelled", "Cancelled."));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new EngineError("cancelled", "Cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (cause) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}
