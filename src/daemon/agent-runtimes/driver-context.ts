import type { AgentPermissionMode } from "../../shared/agent-runtimes.js";
import type { NativeToolResult } from "./native-session.js";
import type { NativeActivity } from "../../shared/contracts.js";
import type { NativeTaskResult } from "./native-task-history.js";
import type { ToolBridge } from "./tool-bridge.js";

/** Why a planning turn refused a request, so the agent can adjust instead of stopping. */
/**
 * How a native agent's proposed plan is kept in the conversation: as a call of
 * this name, whose `plan` argument holds the plan's Markdown.
 */
export const PROPOSED_PLAN_TOOL = "proposed_plan";

export const PLANNING_DENIAL =
  "This is a planning turn: do not change anything. Read files and run only commands that need no approval.";

/** Imports a native image through the project's existing generated-asset pipeline. */
export type SaveGeneratedImage = (
  fileName: string,
  bytes: Uint8Array,
  prompt?: string,
) => Promise<string>;

/** What every protocol adapter is given to run one conversation. */
export interface DriverContext {
  binaryPath: string;
  /** Hears what the agent runs apart from its turns, such as subagents and background commands. */
  onNativeActivity?: (activity?: NativeActivity) => void;
  onNativeTaskResult?: (result: NativeTaskResult) => void;
  workspacePath: string;
  env: Record<string, string>;
  /** A folder of the daemon's for this session's generated files, outside the workspace and removed with the session. */
  privateDirectory: string;
  processDirectory?: string;
  /** OhMyGame's instructions for the project, added to the agent's own. */
  instructions: string;
  bridge: ToolBridge;
  saveGeneratedImage?: SaveGeneratedImage;
  /** The person's choice: the CLI's usual permission mode, or no asking at all. */
  permissionMode: AgentPermissionMode;
  /** Folders that each hold a SKILL.md: plugin Skills and OhMyGame's own. */
  skillDirectories: readonly string[];
  /**
   * A loopback MCP endpoint for agents that can only reach tools over HTTP. Its
   * token belongs to one turn, is revoked when that turn ends, and answers
   * only while `active` says this turn is running.
   */
  httpBridge?: (
    handlers: HttpBridgeHandlers,
  ) => Promise<{ url: string; token: string; revoke: () => void }>;
  model: string;
  reasoningLevel?: string;
  /** Run the model in the agent's fast mode; set only for a model that offers it. */
  fastMode?: boolean;
  contextWindow?: number;
  /** The native session to continue, if the conversation has one. */
  resume?: string;
  /**
   * The pooled Codex app server this conversation shares with others of the
   * same configuration; `idleMs` keeps it that long after the last one.
   */
  codexServer?: { key: string; directory: string; idleMs?: number };
  /**
   * A turn outside a conversation, such as a canvas answer or a panel's
   * assistant: the CLI runs with none of its own tools, MCP servers, hooks,
   * Skills, commands or configured instructions, only `bridge`'s tools, and
   * `instructions` replace its system prompt. `ephemeral` keeps no session
   * to resume.
   */
  sealed?: { ephemeral?: boolean };
}

export interface HttpBridgeHandlers {
  signal: AbortSignal;
  /** Lists every tool, for agents that read the list once per session; calls still follow the current mode. */
  listAll?: boolean;
  /** The signal a tool call runs under, when it is shorter than `signal`, such as the current turn's. */
  callSignal?(): AbortSignal | undefined;
  active(): boolean;
  /** A tool call began; `observe` follows when it ends. */
  onStart?(call: { name: string; args: unknown; callId: string }): void;
  observe(
    call: { name: string; args: unknown; callId: string },
    outcome: { result: NativeToolResult; isError: boolean },
  ): void;
}

/** Stores what a bridged OhMyGame tool returned, so its record keeps the artifact and not just MCP's text. */
export class BridgeResults {
  #results = new Map<string, { result: NativeToolResult; isError: boolean }>();

  record(
    callId: string,
    outcome: { result: NativeToolResult; isError: boolean },
  ): void {
    this.#results.set(callId, outcome);
    if (this.#results.size > 200)
      this.#results.delete(this.#results.keys().next().value!);
  }

  take(
    callId: string,
  ): { result: NativeToolResult; isError: boolean } | undefined {
    const outcome = this.#results.get(callId);
    this.#results.delete(callId);
    return outcome;
  }
}

/** Text a CLI returned for a tool, as OhMyGame's tool result. */
export function textResult(value: unknown): NativeToolResult {
  if (typeof value === "string")
    return { content: [{ type: "text", text: value }] };
  if (Array.isArray(value)) {
    const content: NativeToolResult["content"] = [];
    for (const part of value) {
      if (!part || typeof part !== "object") continue;
      const block = part as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string")
        content.push({ type: "text", text: block.text });
      else if (block.type === "image") {
        const source = block.source as Record<string, unknown> | undefined;
        const data =
          typeof block.data === "string"
            ? block.data
            : typeof source?.data === "string"
              ? source.data
              : undefined;
        const mimeType =
          typeof block.mimeType === "string"
            ? block.mimeType
            : typeof source?.media_type === "string"
              ? source.media_type
              : undefined;
        if (data && mimeType) content.push({ type: "image", data, mimeType });
      }
    }
    return { content };
  }
  if (value === undefined || value === null) return { content: [] };
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/** Pi's names for the file and shell tools every agent has, so their cards look the same whoever ran them. */
export function piToolCall(
  name: string,
  args: Record<string, unknown>,
): { name: string; args: Record<string, unknown> } {
  const file =
    stringValue(args.file_path) ??
    stringValue(args.filePath) ??
    stringValue(args.path);
  switch (name.toLowerCase()) {
    case "bash":
    case "shell":
      return {
        name: "bash",
        args: {
          command: stringValue(args.command) ?? "",
          ...(args.timeout !== undefined ? { timeout: args.timeout } : {}),
          ...(stringValue(args.description)
            ? { description: args.description }
            : {}),
        },
      };
    case "read":
      return {
        name: "read",
        args: {
          ...(file ? { path: file } : {}),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
      };
    case "write":
      return { name: "write", args: { ...(file ? { path: file } : {}) } };
    case "edit":
    case "multiedit":
    case "apply_patch":
    case "patch":
      return { name: "edit", args: { ...(file ? { path: file } : {}) } };
    case "glob":
    case "find":
      return {
        name: "find",
        args: {
          ...(stringValue(args.pattern) ? { pattern: args.pattern } : {}),
          ...(file ? { path: file } : {}),
        },
      };
    case "grep":
      return {
        name: "grep",
        args: {
          ...(stringValue(args.pattern) ? { pattern: args.pattern } : {}),
          ...(file ? { path: file } : {}),
        },
      };
    case "ls":
    case "list":
      return { name: "ls", args: { ...(file ? { path: file } : {}) } };
    default:
      return { name, args };
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** An object field of a native protocol message, if it is one. */
export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A token count a native protocol reported, or 0. */
export function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
