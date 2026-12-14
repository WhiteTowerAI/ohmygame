// MCP servers the person adds for their agents (Settings › MCP connections, `omg mcp-server`), as OhMyGame's MCP
// connections: each is a command to run (with arguments and environment variables) or an address (with request
// headers), on or off. Every chat's agent gets the ones that are on, for its own process only: Claude Code through
// `--mcp-config`, Codex through `-c mcp_servers.*`, Pi through the mcp.json of its folder, which is the engine's
// (never the person's ~/.pi/agent). Their own settings are never changed.
//
// Names, commands and addresses are in `<home>/mcp-servers.json`; the values of environment variables and headers
// are secrets, kept like provider keys (the keychain when it works), and reach the agents as environment variables.
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import type { EngineModule } from "../core/module.ts";
import { Secret } from "../core/secrets.ts";
import { parseStored, readStored, refuseUnreadable, type Stored, unreadableError, writeStored } from "../core/stored.ts";
import { McpOAuth, probeMcpServer } from "./probe.ts";

const FILE = "mcp-servers.json";
const VERSION = 1;
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** A connection as it is kept: names of its variables and headers, not their values. */
export interface McpServer {
  name: string;
  enabled: boolean;
  command?: string;
  args?: string[];
  url?: string;
  env: string[];
  headers: string[];
}

/** A connection that is on, with its values, for an agent's process. */
export interface McpForAgent {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
}

type Values = Record<string, { env?: Record<string, string>; headers?: Record<string, string> }>;

/** Names that differ only in case or in `-` and `_` are the same server to Pi. */
const sameName = (a: string, b: string) => a.toLowerCase().replace(/-/g, "_") === b.toLowerCase().replace(/-/g, "_");

/** One engine home's MCP connections; tells its listeners when they change. */
export class McpServers {
  readonly #file: string;
  readonly #secret: Secret;
  readonly #listeners = new Set<() => void>();

  constructor(home: string) {
    this.#file = path.join(home, FILE);
    this.#secret = new Secret(home, "mcp-secrets.json", "MCP servers");
  }

  /** The connections; a file from another version reads as none and is never written over. */
  list(): McpServer[] {
    return this.#read().servers;
  }

  #read(): { servers: McpServer[]; unreadable?: true } {
    const { value, unreadable } = readStored(this.#file, [] as McpServer[], (stored) =>
      stored.version === VERSION && Array.isArray(stored.servers)
        ? (stored.servers as McpServer[]).filter((server) => typeof server?.name === "string").map((server) => ({ ...server, env: server.env ?? [], headers: server.headers ?? [] }))
        : undefined);
    return { servers: value, ...(unreadable ? { unreadable } : {}) };
  }

  #loadValues(strict = false): Stored<Values> {
    return parseStored(this.#secret.read({ strict }), {}, (value) => (Object.values(value).every((each) => each && typeof each === "object") ? (value as Values) : undefined));
  }

  #values(): Values {
    return this.#loadValues().value;
  }

  /** Writes the connections and their values; refuses over a file it can't read. */
  save(servers: McpServer[], values: Values): void {
    if (this.#read().unreadable) throw unreadableError(this.#file);
    refuseUnreadable(this.#loadValues(true), `The MCP servers' values (in ${this.#secret.keptIn})`);
    writeStored(this.#file, { version: VERSION, servers });
    const kept = Object.fromEntries(Object.entries(values).filter(([name]) => servers.some((server) => server.name === name)));
    if (Object.keys(kept).length) this.#secret.write(JSON.stringify(kept));
    else this.#secret.delete();
    for (const listener of this.#listeners) listener();
  }

  get values(): Values {
    return this.#values();
  }

  /** The connections that are on, with their values. */
  forAgents(): McpForAgent[] {
    const values = this.#values();
    return this.list()
      .filter((server) => server.enabled)
      .map((server) => ({
        name: server.name,
        ...(server.command ? { command: server.command, args: server.args ?? [] } : { url: server.url! }),
        env: Object.fromEntries(server.env.map((key) => [key, values[server.name]?.env?.[key] ?? ""])),
        headers: Object.fromEntries(server.headers.map((key) => [key, values[server.name]?.headers?.[key] ?? ""])),
      }));
  }

  /** One connection (enabled or not) with its secret values, for testing. */
  withValues(name: string): McpForAgent | undefined {
    const server = this.list().find((each) => each.name === name);
    if (!server) return undefined;
    const values = this.#values();
    return {
      name: server.name,
      ...(server.command ? { command: server.command, args: server.args ?? [] } : { url: server.url! }),
      env: Object.fromEntries(server.env.map((key) => [key, values[server.name]?.env?.[key] ?? ""])),
      headers: Object.fromEntries(server.headers.map((key) => [key, values[server.name]?.headers?.[key] ?? ""])),
    };
  }

  /** Sets or replaces one secret header on an HTTP connection (case-insensitively), verifying the endpoint URL when provided. */
  setHeader(name: string, header: string, value: string, expectedUrl?: string): void {
    const servers = this.list();
    const target = servers.find((each) => each.name === name);
    if (!target || !target.url) throw new EngineError("invalid_input", `${name} is not an HTTP MCP connection.`);
    if (expectedUrl && target.url !== expectedUrl) {
      throw new EngineError("conflict", `${name}'s URL changed while authorizing; start authorization again.`);
    }
    const lower = header.toLowerCase();
    const headers = [...target.headers.filter((each) => each.toLowerCase() !== lower), header];
    const values = { ...this.#values() };
    const existingHeaders = Object.fromEntries(Object.entries(values[name]?.headers ?? {}).filter(([key]) => key.toLowerCase() !== lower));
    values[name] = { ...values[name], headers: { ...existingHeaders, [header]: value } };
    this.save(
      servers.map((each) => (each.name === name ? { ...each, headers } : each)),
      values,
    );
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

const byHome = new Map<string, McpServers>();

/** The one `McpServers` of `home`, shared by the modules and drivers of an engine. */
export function mcpServers(home: string): McpServers {
  const resolved = path.resolve(home);
  let servers = byHome.get(resolved);
  if (!servers) byHome.set(resolved, (servers = new McpServers(resolved)));
  return servers;
}

/** `KEY=value` (or `KEY` alone, keeping the value it has) for a variable; `Name: value` (or `Name`) for a header. */
function pairs(given: string[] | undefined, kind: "env" | "header", old: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!given) return undefined;
  const result: Record<string, string> = {};
  for (const item of given) {
    const at = kind === "env" ? item.indexOf("=") : item.indexOf(":");
    const key = (at < 0 ? item : item.slice(0, at)).trim();
    if (!(kind === "env" ? VARIABLE : HEADER).test(key)) throw new EngineError("invalid_input", kind === "env" ? `${key || item} isn't a variable's name; give KEY=value.` : `${key || item} isn't a header's name; give "Name: value".`);
    if (at >= 0) result[key] = kind === "env" ? item.slice(at + 1) : item.slice(at + 1).trim();
    else if (old?.[key] !== undefined) result[key] = old[key]!;
    else throw new EngineError("invalid_input", `${key} has no value yet; give ${kind === "env" ? `${key}=value` : `"${key}: value"`}.`);
  }
  return result;
}

function describe(server: McpServer): string {
  const how = server.command ? [server.command, ...(server.args ?? [])].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ") : server.url!;
  const secrets = [...server.env, ...server.headers.map((header) => `${header} header`)];
  return `${server.name}  ${server.enabled ? "on" : "off"}  ${how}${secrets.length ? `  (${secrets.join(", ")} set)` : ""}`;
}

const shape = {
  command: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "The command that runs the server and its arguments (after --)" })),
  url: Type.Optional(Type.String({ pattern: "^https?://", description: "The server's address, for one reached over HTTP" })),
  env: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "An environment variable for the command, KEY=value; its value is kept as a secret" })),
  header: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'A request header for the address, "Name: value"; its value is kept as a secret' })),
};

export function mcpModule(): EngineModule {
  return ({ home, catalog }) => {
    const store = mcpServers(home);
    const oauth = new McpOAuth();
    const find = (name: string) => {
      const server = store.list().find((each) => each.name === name);
      if (!server) throw new EngineError("not_found", `There is no MCP connection called ${name}.`, { next: "omg mcp-server list" });
      return server;
    };
    /** The connection `input` describes, from `old` for what it leaves out. */
    const build = (name: string, input: { command?: string[]; url?: string; env?: string[]; header?: string[] }, old?: McpServer): { server: Omit<McpServer, "enabled">; values: Values[string] } => {
      if (input.command && input.url) throw new EngineError("invalid_input", "Give a command or an address, not both.");
      const oldValues = old ? store.values[old.name] : undefined;
      const command = input.command ?? (input.url ? undefined : old?.command ? [old.command, ...(old.args ?? [])] : undefined);
      const url = input.url ?? (input.command ? undefined : old?.url);
      if (!command && !url) throw new EngineError("invalid_input", "Give the command that runs the server (after --), or its address with --url.");
      const env = pairs(input.env, "env", oldValues?.env) ?? (command && old?.command ? oldValues?.env : undefined) ?? {};
      const headers = pairs(input.header, "header", oldValues?.headers) ?? (url && old?.url ? oldValues?.headers : undefined) ?? {};
      if (url && Object.keys(env).length) throw new EngineError("invalid_input", "Environment variables are for a command; an address takes headers.");
      if (command && Object.keys(headers).length) throw new EngineError("invalid_input", "Headers are for an address; a command takes environment variables.");
      return {
        server: { name, ...(command ? { command: command[0]!, args: command.slice(1) } : { url: url! }), env: Object.keys(env), headers: Object.keys(headers) },
        values: { ...(Object.keys(env).length ? { env } : {}), ...(Object.keys(headers).length ? { headers } : {}) },
      };
    };
    catalog.register(
      defineEntry({
        name: "mcp_list",
        command: ["mcp-server", "list"],
        agents: false,
        summary: "List the MCP servers your agents get",
        description: "The MCP connections added in Settings or with `omg mcp-server add`: each a command or an address, on or off. Every chat's agent (Claude Code, Codex, Pi) gets the ones that are on. Values of variables and headers aren't shown.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        async run() {
          const servers = store.list();
          return { text: servers.length ? servers.map(describe).join("\n") : "No MCP connections yet. `omg mcp-server add <name> -- <command>` adds one.", data: { servers } };
        },
      }),
      defineEntry({
        name: "mcp_add",
        command: ["mcp-server", "add"],
        agents: false,
        localOnly: true,
        summary: "Add an MCP server for your agents",
        description:
          "Adds an MCP connection every chat's agent gets from its next start: a command (`omg mcp-server add files -- npx -y @modelcontextprotocol/server-filesystem .`, with --env KEY=value) or an address (--url, with --header \"Name: value\"). Values of variables and headers are kept as secrets. Names are letters, digits, - and _; not ohmygame.",
        risk: "write",
        scope: "global",
        positional: ["name", "command"],
        input: Type.Object({
          name: Type.String({ pattern: NAME.source, description: "What the agents call it: letters, digits, - and _" }),
          ...shape,
          disabled: Type.Boolean({ default: false, description: "Add it turned off" }),
        }),
        async run(input) {
          if (sameName(input.name, "ohmygame")) throw new EngineError("invalid_input", "ohmygame is OhMyGame's own MCP server; give another name.");
          const servers = store.list();
          const taken = servers.find((server) => sameName(server.name, input.name));
          if (taken) throw new EngineError("conflict", `There is already an MCP connection called ${taken.name}.`, { next: `omg mcp-server update ${taken.name}` });
          const { server, values } = build(input.name, input);
          const added: McpServer = { ...server, enabled: !input.disabled };
          store.save([...servers, added], { ...store.values, [input.name]: values });
          return { text: `Added ${describe(added)}. Agents get it when they next start.`, data: { server: added } };
        },
      }),
      defineEntry({
        name: "mcp_update",
        command: ["mcp-server", "update"],
        agents: false,
        localOnly: true,
        summary: "Change an MCP server your agents get, or turn it on or off",
        description: "Changes what is given and keeps the rest: a new command (after --) or --url, --env and --header (KEY alone keeps its value; giving any replaces the list), --enabled or --no-enabled. Agents working now keep the old one until their turn ends.",
        risk: "write",
        scope: "global",
        positional: ["name", "command"],
        input: Type.Object({ name: Type.String({ minLength: 1 }), ...shape, enabled: Type.Optional(Type.Boolean({ description: "Turn it on, or off with --no-enabled" })) }),
        async run(input) {
          const old = find(input.name);
          const { server, values } = build(old.name, input, old);
          const changed: McpServer = { ...server, enabled: input.enabled ?? old.enabled };
          store.save(
            store.list().map((each) => (each.name === old.name ? changed : each)),
            { ...store.values, [old.name]: values },
          );
          if (changed.url !== old.url) oauth.cancel(old.name);
          return { text: `Changed ${describe(changed)}.`, data: { server: changed } };
        },
      }),
      defineEntry({
        name: "mcp_remove",
        command: ["mcp-server", "remove"],
        agents: false,
        localOnly: true,
        summary: "Remove an MCP server your agents get",
        description: "Takes the connection and its kept values away; agents no longer get it from their next start.",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({ name: Type.String({ minLength: 1 }) }),
        async run(input) {
          const old = find(input.name);
          const values = store.values;
          delete values[old.name];
          store.save(
            store.list().filter((each) => each.name !== old.name),
            values,
          );
          oauth.cancel(old.name);
          return { text: `Removed ${old.name}.`, data: { name: old.name } };
        },
      }),
      defineEntry({
        name: "mcp_test",
        command: ["mcp-server", "test"],
        agents: false,
        localOnly: true,
        summary: "Test an MCP connection and count its tools",
        description: "Connects to a configured MCP server (HTTP or stdio), runs initialize and tools/list, and reports whether it is connected, needs OAuth authorization, or failed.",
        risk: "read",
        scope: "global",
        positional: ["name"],
        input: Type.Object({ name: Type.String({ minLength: 1 }) }),
        async run(input, context) {
          const target = store.withValues(input.name);
          if (!target) throw new EngineError("not_found", `There is no MCP connection called ${input.name}.`, { next: "omg mcp-server list" });
          const result = await probeMcpServer(target, context.signal);
          const text =
            result.status === "connected"
              ? `${target.name}: connected (${result.toolCount} tool${result.toolCount === 1 ? "" : "s"}).`
              : result.status === "needs_auth"
                ? `${target.name}: authorization required.`
                : `${target.name}: failed (${result.error ?? "unknown error"}).`;
          return { text, data: { name: target.name, ...result } };
        },
      }),
      defineEntry({
        name: "mcp_auth_start",
        command: ["mcp-server", "auth"],
        agents: false,
        localOnly: true,
        summary: "Start OAuth authorization for an HTTP MCP connection",
        description: "Discovers the server's OAuth 2.1 metadata, opens a temporary localhost callback listener, and returns the authorization URL to open in a browser.",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({ name: Type.String({ minLength: 1 }) }),
        async run(input, context) {
          const old = find(input.name);
          if (!old.url) throw new EngineError("invalid_input", "OAuth authorization is only for HTTP MCP connections.");
          const boundUrl = old.url;
          const started = await oauth.start(old.name, boundUrl, (token) => store.setHeader(old.name, "Authorization", `Bearer ${token}`, boundUrl), context.signal);
          return {
            text: `Open this URL in your browser to authorize ${old.name}:\n${started.authorizationUrl}`,
            data: { name: old.name, ...started },
          };
        },
      }),
      defineEntry({
        name: "mcp_auth_complete",
        command: ["mcp-server", "auth-complete"],
        agents: false,
        localOnly: true,
        summary: "Complete or cancel OAuth authorization for an HTTP MCP connection",
        description: "Finishes a pending authorization started by `omg mcp-server auth`: pass the callback URL if the browser could not reach localhost, omit it once the browser redirected back, or pass --cancel to discard it.",
        risk: "write",
        scope: "global",
        positional: ["name", "callback"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          callback: Type.Optional(Type.String({ description: "Callback URL from the browser, if automatic redirect did not complete" })),
          cancel: Type.Optional(Type.Boolean({ default: false, description: "Cancel a pending authorization without saving a token" })),
        }),
        async run(input, context) {
          const old = find(input.name);
          if (input.cancel) {
            oauth.cancel(old.name);
            return { text: `Cancelled authorization for ${old.name}.`, data: { name: old.name, cancelled: true } };
          }
          await oauth.complete(old.name, input.callback, context.signal);
          const target = store.withValues(old.name)!;
          const result = await probeMcpServer(target, context.signal);
          return {
            text: result.status === "connected" ? `Authorized ${old.name} (${result.toolCount} tool${result.toolCount === 1 ? "" : "s"}).` : `Saved authorization for ${old.name}.`,
            data: { name: old.name, ...result },
          };
        },
      }),
    );
    return {
      stop: async () => {
        oauth.stop();
      },
    };
  };
}

/**
 * The servers with each value replaced by `${OMG_MCP_<n>_<E|H><m>}`, and those variables with the values: for an
 * agent that expands variables in its MCP settings (Claude Code, Pi), so no value is in a file or an argument list.
 */
export function mcpVariables(servers: McpForAgent[]): { servers: McpForAgent[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const swap = (values: Record<string, string>, server: number, kind: "E" | "H") =>
    Object.fromEntries(
      Object.entries(values).map(([key, value], index) => {
        const variable = `OMG_MCP_${server}_${kind}${index}`;
        env[variable] = value;
        return [key, `\${${variable}}`];
      }),
    );
  return { servers: servers.map((server, index) => ({ ...server, env: swap(server.env, index, "E"), headers: swap(server.headers, index, "H") })), env };
}

/** The servers as an `mcpServers` object, as Claude Code's --mcp-config and Pi's mcp.json take them. */
export function mcpServersObject(servers: McpForAgent[]): Record<string, unknown> {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.command
        ? { type: "stdio", command: server.command, args: server.args ?? [], ...(Object.keys(server.env).length ? { env: server.env } : {}) }
        : { type: "http", url: server.url, ...(Object.keys(server.headers).length ? { headers: server.headers } : {}) },
    ]),
  );
}
