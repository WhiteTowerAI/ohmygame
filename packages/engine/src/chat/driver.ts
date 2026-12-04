// How the chat module talks to one coding agent. A driver starts the agent's own process for a chat and
// translates its protocol (Claude Code's stream-json, Codex's app-server) into these calls; it runs no model
// and no tool loop of its own (H9).
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatAnswer } from "@omg/protocol";

/** What a driver reports while a chat's agent runs. */
export interface DriverSink {
  /** The agent's own id for this conversation, to resume it later. */
  session(id: string): void;
  /** More text for the agent's reply `item` (an id the driver picks, unique in the chat). */
  text(item: string, delta: string): void;
  /** A tool call started or changed; `title` is one line a person reads. */
  tool(item: string, title: string, status: "running" | "done" | "failed", detail?: string): void;
  /** Needs a person's yes; resolves with the answer, or "no" if the turn is stopped first. */
  confirm(request: { title: string; detail?: string; always: boolean }): Promise<ChatAnswer>;
  /** The turn ended: by itself, stopped, or failed with `error` (what to tell the person). */
  ended(outcome: { stopped?: boolean; error?: string }): void;
  /** The process is gone; `error` when it wasn't asked to go. */
  exited(error?: string): void;
}

/** A running agent process for one chat. */
export interface DriverSession {
  /** Starts a turn with the person's message. */
  send(text: string): void;
  /** Stops the current turn; the process stays for the next message. */
  stop(): void;
  /** Ends the process. */
  close(): Promise<void>;
}

export interface StartOptions {
  /** The project folder; the agent works here. */
  cwd: string;
  /** The agent's session to resume, from an earlier `session()`. */
  resume?: string;
  /** Added to the agent's environment. */
  env: Record<string, string>;
}

export interface AgentDriver {
  /** Shown in the UI, e.g. "Claude Code". */
  title: string;
  start(options: StartOptions, sink: DriverSink): DriverSession;
}

/**
 * An agent's program: `override` (an `OMG_…` setting), else the PATH, else where installers usually put it, since
 * an engine started from the desktop app doesn't get the shell's PATH. The bare name when none is there.
 */
export function findProgram(name: string, override: string | undefined, more: string[] = [], env: NodeJS.ProcessEnv = process.env): string {
  if (override) return override;
  const folders = [...(env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local/bin"), ...more, "/opt/homebrew/bin", "/usr/local/bin"];
  for (const folder of folders) if (folder && existsSync(path.join(folder, name))) return path.join(folder, name);
  return name;
}
