// Outside agents using OhMyGame through `omg mcp`, as OhMyGame's Settings › MCP Server shows them: how to connect
// one (`omg setup`, or the command, arguments and Skill for any MCP client), and the clients that have, by the name
// they gave (`clientInfo.name`), when they last called and how many times. `mcp.server` off refuses their calls; a
// chat's own agents, which use `omg mcp` too, carry their chat and are neither refused nor listed.
// Kept in <home>/mcp-clients.json.
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { builtinSkill } from "../skills/library.ts";
import { readStored, replaceFile } from "../core/stored.ts";

const FILE = "mcp-clients.json";
const VERSION = 1;
/** The oldest go first past this many. */
const KEEP = 20;

export interface McpClient {
  name: string;
  firstAt: string;
  lastUsedAt: string;
  calls: number;
}

export class McpClients {
  readonly #file: string;
  readonly #config: Config;
  #clients: McpClient[] | undefined;
  /** A file from another version, or damaged: read as empty, never written over. */
  #unreadable = false;
  #writing: Promise<void> = Promise.resolve();

  constructor(home: string, config: Config) {
    this.#file = path.join(home, FILE);
    this.#config = config;
  }

  get enabled(): boolean {
    return this.#config.get("mcp.server").value !== "off";
  }

  list(): McpClient[] {
    if (!this.#clients) {
      const stored = readStored(this.#file, [] as McpClient[], (saved) =>
        saved.version === VERSION && Array.isArray(saved.clients)
          ? (saved.clients as McpClient[]).filter((client) => typeof client?.name === "string" && typeof client.lastUsedAt === "string")
          : undefined);
      this.#clients = stored.value;
      this.#unreadable = Boolean(stored.unreadable);
    }
    return [...this.#clients].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  /** A call from an outside client: refused while `mcp.server` is off, else counted. */
  called(name: string): void {
    if (!this.enabled) throw new EngineError("unavailable", "OhMyGame's MCP server is turned off on this computer, so outside agents can't use it.", { next: "omg config set mcp.server on" });
    const now = new Date().toISOString();
    const clients = this.list();
    const known = clients.find((client) => client.name === name);
    if (known) {
      known.lastUsedAt = now;
      known.calls++;
    } else clients.unshift({ name, firstAt: now, lastUsedAt: now, calls: 1 });
    this.#clients = clients.slice(0, KEEP);
    if (this.#unreadable) return;
    const text = `${JSON.stringify({ version: VERSION, clients: this.#clients }, null, 2)}\n`;
    this.#writing = this.#writing
      .then(async () => {
        await mkdir(path.dirname(this.#file), { recursive: true });
        await writeFile(`${this.#file}.tmp`, text);
        await replaceFile(`${this.#file}.tmp`, this.#file);
      })
      .catch(() => undefined);
  }
}

/** What an MCP client is given to start OhMyGame's server: this engine's omg, and its home when not the default. */
function connection(home: string) {
  const command = process.env.OMG_CLI || "omg";
  const usual = path.join(os.homedir(), ".ohmygame");
  return { command, args: ["mcp"], env: path.resolve(home) === usual ? {} : { OMG_HOME: path.resolve(home) }, skill: builtinSkill() };
}

export function mcpClientEntries(clients: McpClients, home: string): Entry[] {
  return [
    defineEntry({
      name: "mcp_clients",
      command: ["mcp-clients"],
      agents: false,
      summary: "How outside agents connect to OhMyGame over MCP, and which have",
      description:
        "OhMyGame's MCP server (`omg mcp`) lets agents outside OhMyGame, such as Claude Code and Codex in a terminal, use its tools. `omg setup claude` or `omg setup codex` connects one; any other MCP client runs the command and arguments given here, and can copy the Skill folder. Lists the clients that have called, newest first. `mcp.server` off refuses them.",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run() {
        const listed = clients.list();
        const connect = connection(home);
        const env = Object.entries(connect.env).map(([key, value]) => `${key}=${value}`);
        const text = [
          `OhMyGame's MCP server is ${clients.enabled ? "on" : "off (`omg config set mcp.server on` turns it on)"}.`,
          "Connect Claude Code or Codex: omg setup claude, omg setup codex.",
          `Any other MCP client: ${connect.command} ${connect.args.join(" ")}${env.length ? ` with ${env.join(" ")}` : ""}.`,
          ...(connect.skill ? [`Skill (optional): copy ${connect.skill} into ~/.claude/skills or ~/.agents/skills.`] : []),
          listed.length ? "Recent connections:" : "No outside agent has connected yet.",
          ...listed.map((client) => `  ${client.name}  last ${client.lastUsedAt}, ${client.calls} tool call${client.calls === 1 ? "" : "s"}`),
        ].join("\n");
        return { text, data: { enabled: clients.enabled, connect, setup: ["omg setup claude", "omg setup codex"], clients: listed } };
      },
    }),
  ];
}
