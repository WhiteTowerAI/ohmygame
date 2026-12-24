// Engine-owned per-project fallback permission rules (`<home>/permissions.json`), exact permission key helpers,
// and OhMyGame MCP tool recognition shared across chat drivers.
import path from "node:path";
import type { ChatPermissionMode } from "@omg/protocol";
import { readStored, refuseUnreadable, writeStored } from "../core/stored.ts";
import type { ChatMeta } from "./store.ts";

const PERMISSIONS_FILE = "permissions.json";
const VERSION = 1;

/** Effective permission mode of a chat, honoring legacy `auto: true` when `permission` is unset. */
export function permissionOf(meta: Pick<ChatMeta, "permission" | "auto">): ChatPermissionMode {
  if (meta.permission === "ask" || meta.permission === "accept-edits" || meta.permission === "auto" || meta.permission === "bypass") return meta.permission;
  return meta.auto ? "auto" : "accept-edits";
}

function loadStore(home: string) {
  return readStored<Record<string, string[]>>(path.join(home, PERMISSIONS_FILE), {}, (value) => {
    if (value.version !== VERSION || !value.projects || typeof value.projects !== "object" || Array.isArray(value.projects)) return undefined;
    const out: Record<string, string[]> = {};
    for (const [project, rules] of Object.entries(value.projects as Record<string, unknown>)) {
      if (!Array.isArray(rules) || !rules.every((each) => typeof each === "string")) return undefined;
      out[project] = rules as string[];
    }
    return out;
  });
}

/** Reads project-scoped "always allow" fallback rules from engine-owned `<home>/permissions.json`. */
export function readProjectPermissions(home: string, project: string): string[] {
  return loadStore(home).value[project] ?? [];
}

/** Adds one fallback "always allow" rule to engine-owned `<home>/permissions.json` if not already present. */
export function addProjectPermission(home: string, project: string, rule: string): string[] {
  const stored = loadStore(home);
  refuseUnreadable(stored, PERMISSIONS_FILE);
  const existing = stored.value[project] ?? [];
  if (existing.includes(rule)) return existing;
  const next = [...existing, rule];
  writeStored(path.join(home, PERMISSIONS_FILE), { version: VERSION, projects: { ...stored.value, [project]: next } });
  return next;
}

/** Clears all project-scoped fallback permission rules for `project` in engine-owned `<home>/permissions.json`. */
export function clearProjectPermissions(home: string, project: string): void {
  const stored = loadStore(home);
  refuseUnreadable(stored, PERMISSIONS_FILE);
  if (!(project in stored.value)) return;
  const projects = { ...stored.value };
  delete projects[project];
  writeStored(path.join(home, PERMISSIONS_FILE), { version: VERSION, projects });
}

/** Exact key for a shell command approval, scoped to the full command and working directory shown in the prompt. */
export function commandPermissionKey(agent: string, command: string, cwd?: string | null): string {
  const trimmed = command.trim().replace(/\s+/g, " ");
  return `${agent}\0cmd\0${JSON.stringify([trimmed, cwd ?? null])}`;
}

/** Exact key for a file or folder approval: matches the exact path shown in the prompt without widening to siblings. */
export function pathPermissionKey(agent: string, action: string, target: string): string {
  const normalized = target.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return `${agent}\0${action}\0${normalized}`;
}

/** Catalog command words as an `ohmygame` MCP tool name (matching `crates/omg/src/mcp.rs`). */
export function mcpToolName(command: readonly string[]): string {
  return command.join("_").replace(/-/g, "_");
}

/** Scoped key for an MCP tool call: keyed by server + tool name so different arguments (e.g. sprite IDs) share one rule. */
export function mcpPermissionKey(server: string | undefined, tool: string): string {
  return `mcp\0${(server ?? "").toLowerCase()}\0${tool}`;
}

/**
 * Extracts a tool identifier from an agent tool title/name when it represents an MCP tool call
 * (e.g. `MCP Tool pixel_sprites_add`, `mcp__ohmygame__pixel_sprites_add`, `ohmygame:pixel_sprites_add`).
 */
export function parseMcpTool(title?: string, name?: string): { server?: string; tool?: string; explicitMcp?: boolean } {
  const candidates = [name, title].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  for (const raw of candidates) {
    const trimmed = raw.trim();
    const doubleUnder = /^mcp__([a-z0-9_-]+)__([a-z0-9_-]+)$/i.exec(trimmed);
    if (doubleUnder) return { server: doubleUnder[1]!, tool: doubleUnder[2]!, explicitMcp: true };
    const prefixed = /^MCP\s+Tool\s+([a-z0-9_.:/-]+)$/i.exec(trimmed);
    if (prefixed) {
      const inner = prefixed[1]!;
      const split = /^([a-z0-9_-]+)[:/]([a-z0-9_-]+)$/i.exec(inner);
      return split ? { server: split[1]!, tool: split[2]!, explicitMcp: true } : { tool: inner, explicitMcp: true };
    }
    const colon = /^([a-z0-9_-]+):([a-z0-9_-]+)$/i.exec(trimmed);
    if (colon) return { server: colon[1]!, tool: colon[2]! };
  }
  return {};
}

/**
 * Returns true only when a permission request unambiguously refers to one of OhMyGame's own MCP tools (which OhMyGame
 * itself gates for `paid` and `public` risk entries in `Chats.ask`). Shell commands and unrelated display titles never match.
 */
export function isOhMyGameMcpTool(title: string | undefined, name: string | undefined, command: string | undefined, ohmygameTools?: ReadonlySet<string>): boolean {
  if (command) return false;
  const parsed = parseMcpTool(title, name);
  if (parsed.server?.toLowerCase() === "ohmygame") return true;
  if (!ohmygameTools?.size) return false;
  // ACP servers such as agy format single-server MCP calls as `MCP Tool <tool>` without repeating the server name.
  if (parsed.explicitMcp && !parsed.server && parsed.tool && ohmygameTools.has(parsed.tool)) return true;
  return false;
}
