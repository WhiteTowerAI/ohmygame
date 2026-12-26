// Outside agents using OhMyGame through `omg mcp`, as OhMyGame's Settings › MCP Server shows them: how to connect
// one (`omg setup`, or the command, arguments and Skill for any MCP client), and the clients that have, by the name
// they gave (`clientInfo.name`), when they last called and how many times. `mcp.server` off refuses their calls; a
// chat's own agents, which use `omg mcp` too, carry their chat and are neither refused nor listed.
// Kept in <home>/mcp-clients.json.
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { onPath, runnable, userPathRead } from "../core/process.ts";
import { samePath } from "../core/relative.ts";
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

export interface CliStatus {
  /** Absolute path to the `omg` binary that started this engine (`OMG_CLI`), or `"omg"` when unset. */
  command: string;
  /** Whether running `omg` from the user's terminal PATH resolves to this binary. */
  onPath: boolean;
  /** First runnable `omg` found on the user's terminal PATH, if any. */
  found?: string;
  /** True when another `omg` binary on PATH shadows this engine's `omg`. */
  shadowed?: boolean;
  /** True when the shadowing `omg` on PATH belongs to another OhMyGame install (safe to repoint). */
  stale?: boolean;
  /** True when running from a self-contained macOS `.app` bundle (`.../Contents/MacOS/omg`). */
  macApp?: boolean;
  /** True when running from a transient macOS mount (mounted DMG or AppTranslocation). */
  transient?: boolean;
}

function isOhMyGameCliPath(resolved: string): boolean {
  const normalized = resolved.replace(/\\/g, "/");
  return normalized.endsWith("/OhMyGame.app/Contents/MacOS/omg") || normalized.endsWith("/omg/bin/omg") || normalized.endsWith("/omg/bin/omg.exe");
}

/** True when a macOS `.app` CLI path lives on a transient mount (AppTranslocation or a mounted DMG with its `Applications` symlink). */
export function isTransientMacApp(command: string, volumesRoot = "/Volumes"): boolean {
  const parts = command.split(/[\\/]/).filter(Boolean);
  if (parts.includes("AppTranslocation")) return true;
  if (!command.endsWith("/Contents/MacOS/omg")) return false;
  const bundleParent = path.posix.dirname(path.posix.dirname(path.posix.dirname(path.posix.dirname(command))));
  const prefix = volumesRoot.endsWith("/") ? volumesRoot : `${volumesRoot}/`;
  if (!bundleParent.startsWith(prefix)) return false;
  try {
    return lstatSync(path.join(bundleParent, "Applications")).isSymbolicLink();
  } catch {
    return false;
  }
}

function real(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/** Reports whether the `omg` CLI that started this engine is reachable by name on the user's terminal PATH. */
export async function cliStatus(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; volumesRoot?: string } = {},
): Promise<CliStatus> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (env === process.env && platform === process.platform) await userPathRead();
  const explicit = env.OMG_CLI?.trim() || undefined;
  const command = explicit ?? "omg";
  const found = onPath("omg", env, { accept: (file) => runnable(file, env, platform), platform });
  const macApp = platform === "darwin" && path.posix.isAbsolute(command) && command.endsWith("/Contents/MacOS/omg");
  const transient = macApp ? isTransientMacApp(command, options.volumesRoot) : false;
  if (!found) {
    return { command, onPath: false, ...(macApp ? { macApp: true } : {}), ...(transient ? { transient: true } : {}) };
  }
  const resolvedFound = real(found);
  const same = explicit ? samePath(resolvedFound, real(explicit), platform) : true;
  const stale = !same && isOhMyGameCliPath(resolvedFound);
  return {
    command,
    onPath: same,
    found,
    ...(!same ? { shadowed: true } : {}),
    ...(stale ? { stale: true } : {}),
    ...(macApp ? { macApp: true } : {}),
    ...(transient ? { transient: true } : {}),
  };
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
        "OhMyGame's MCP server (`omg mcp`) lets external agents such as Codex or Claude Code use its tools. `omg setup codex` installs the Skill and registers MCP; `omg setup claude` installs the Skill for CLI use. Other MCP clients run the command and arguments given here and can copy the Skill folder. Lists clients that have called, newest first. `mcp.server` off refuses MCP connections.",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run() {
        const listed = clients.list();
        const connect = connection(home);
        const cli = await cliStatus();
        const env = Object.entries(connect.env).map(([key, value]) => `${key}=${value}`);
        const text = [
          `OhMyGame's MCP server is ${clients.enabled ? "on" : "off (`omg config set mcp.server on` turns it on)"}.`,
          "Connect Claude Code or Codex: omg setup claude, omg setup codex.",
          `Any other MCP client: ${connect.command} ${connect.args.join(" ")}${env.length ? ` with ${env.join(" ")}` : ""}.`,
          ...(connect.skill ? [`Skill (optional): copy ${connect.skill} into ~/.claude/skills or ~/.agents/skills.`] : []),
          listed.length ? "Recent connections:" : "No outside agent has connected yet.",
          ...listed.map((client) => `  ${client.name}  last ${client.lastUsedAt}, ${client.calls} tool call${client.calls === 1 ? "" : "s"}`),
        ].join("\n");
        return { text, data: { enabled: clients.enabled, connect, cli, setup: ["omg setup claude", "omg setup codex"], clients: listed } };
      },
    }),
  ];
}
