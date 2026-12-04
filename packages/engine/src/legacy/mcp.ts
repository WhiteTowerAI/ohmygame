// A small MCP client for the old daemon's `/external-mcp`: JSON over POST, no
// event stream. One session per working folder, since the folder picks the project.
import { EngineError } from "../errors.ts";
import type { LegacyMcpEndpoint } from "./daemon.ts";

const ROOTS_HEADER = "x-ohmygame-roots";
const PROTOCOL = "2025-06-18";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  content?: { type: string; text?: string; mimeType?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

export class LegacyMcpClient {
  readonly #endpoint: () => Promise<LegacyMcpEndpoint>;
  readonly #sessions = new Map<string, { id: string; endpoint: LegacyMcpEndpoint }>();
  #nextId = 1;

  /** `endpoint` starts the daemon when needed and returns where it listens. */
  constructor(endpoint: () => Promise<LegacyMcpEndpoint>) {
    this.#endpoint = endpoint;
  }

  /** Forgets sessions, e.g. after the daemon restarted. */
  reset(): void {
    this.#sessions.clear();
  }

  async listTools(cwd: string | undefined): Promise<McpTool[]> {
    const result = (await this.#request(cwd, "tools/list", {})) as { tools?: McpTool[] };
    return result.tools ?? [];
  }

  async callTool(cwd: string | undefined, name: string, args: unknown, signal?: AbortSignal): Promise<McpToolResult> {
    return (await this.#request(cwd, "tools/call", { name, arguments: args }, signal)) as McpToolResult;
  }

  async #request(cwd: string | undefined, method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const session = await this.#session(cwd);
      const response = await this.#post(session.endpoint, cwd, { jsonrpc: "2.0", id: this.#nextId++, method, params }, session.id, signal);
      // The daemon restarted or dropped the session: start a new one, once.
      if ((response.status === 404 || response.status === 401) && attempt === 0) {
        this.#sessions.delete(cwd ?? "");
        continue;
      }
      return rpcResult(response);
    }
  }

  async #session(cwd: string | undefined): Promise<{ id: string; endpoint: LegacyMcpEndpoint }> {
    const key = cwd ?? "";
    const known = this.#sessions.get(key);
    if (known) return known;
    const endpoint = await this.#endpoint();
    const response = await this.#post(endpoint, cwd, {
      jsonrpc: "2.0",
      id: this.#nextId++,
      method: "initialize",
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "ohmygame-next", version: "0" } },
    });
    rpcResult(response);
    const id = response.session;
    if (!id) throw new EngineError("unavailable", "The OhMyGame daemon did not start an MCP session.");
    await this.#post(endpoint, cwd, { jsonrpc: "2.0", method: "notifications/initialized" }, id);
    const session = { id, endpoint };
    this.#sessions.set(key, session);
    return session;
  }

  async #post(endpoint: LegacyMcpEndpoint, cwd: string | undefined, body: unknown, session?: string, signal?: AbortSignal) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${endpoint.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
    };
    if (session) headers["mcp-session-id"] = session;
    // JSON in a header must be ASCII: the daemon parses it, so escape the rest.
    if (cwd) headers[ROOTS_HEADER] = JSON.stringify([cwd]).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    let response: Response;
    try {
      response = await fetch(endpoint.url, { method: "POST", headers, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new EngineError("unavailable", `Could not reach the OhMyGame daemon: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: true });
    }
    const text = await response.text();
    return { status: response.status, session: response.headers.get("mcp-session-id") ?? undefined, body: text ? (JSON.parse(text) as unknown) : undefined };
  }
}

function rpcResult(response: { status: number; body: unknown }): unknown {
  const body = response.body as { result?: unknown; error?: { message?: string } } | undefined;
  if (response.status >= 400 || !body) {
    const message = (body as { error?: unknown } | undefined)?.error;
    throw new EngineError("unavailable", `The OhMyGame daemon answered HTTP ${response.status}${typeof message === "string" ? `: ${message}` : ""}`);
  }
  if (body.error) throw new EngineError("failed", body.error.message ?? "The OhMyGame daemon reported an error");
  return body.result;
}
