// Drives Claude Code for a chat (H9): one long-lived `claude -p` per chat speaking stream-json on stdin and
// stdout. Its permission requests come to us as `can_use_tool` control requests and become questions in the
// chat. It runs in the project in `acceptEdits` mode with `omg` allowed, so the person is asked about other
// commands by Claude Code and about spending and publishing by the engine. The person's own Claude Code
// settings, sign-in and Skills apply.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { AgentDriver, DriverSink } from "./driver.ts";

/** Told to Claude Code on top of its own prompt. Agents read English. */
const INSTRUCTIONS =
  "You are in a chat inside OhMyGame, working on the game in the current folder. The person reads your replies in a chat panel, maybe on a phone: keep them short. Use the `omg` command for OhMyGame (generating images and sounds, playtesting with `omg play`; see `omg help`). Spending credits and publishing ask the person in the chat; when they say no, don't try again unless they ask.";
const STOP_GRACE_MS = 3_000;

type Message = Record<string, any>;

export interface ClaudeOptions {
  /** The program and its first arguments; by default `claude` found as `claudePath()` does. */
  command?: string[];
}

/** Where Claude Code is: `OMG_CLAUDE`, the PATH, or where its installers put it (apps started from Finder lack the shell's PATH). */
export function claudePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OMG_CLAUDE) return env.OMG_CLAUDE;
  const home = os.homedir();
  const folders = [...(env.PATH ?? "").split(path.delimiter), path.join(home, ".local/bin"), path.join(home, ".claude/local"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const folder of folders) {
    const candidate = folder && path.join(folder, "claude");
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "claude";
}

/** One line a person reads for a tool call, e.g. "Ran omg play" or "Edited game.js". */
export function describeTool(name: string, input: Message, cwd: string): string {
  const file = (value: unknown) => (typeof value === "string" ? (path.isAbsolute(value) ? path.relative(cwd, value) || "." : value) : "a file");
  const line = (value: unknown, length = 80) => {
    const text = String(value ?? "").split("\n")[0]!.trim();
    return text.length > length ? `${text.slice(0, length - 1)}…` : text;
  };
  switch (name) {
    case "Bash":
      return `Ran ${line(input.command)}`;
    case "Write":
      return `Wrote ${file(input.file_path)}`;
    case "Edit":
    case "MultiEdit":
      return `Edited ${file(input.file_path)}`;
    case "Read":
      return `Read ${file(input.file_path)}`;
    case "Glob":
    case "Grep":
      return `Searched for ${line(input.pattern, 60)}`;
    case "WebFetch":
      return `Fetched ${line(input.url)}`;
    case "WebSearch":
      return `Searched the web for ${line(input.query, 60)}`;
    case "TodoWrite":
      return "Updated its to-do list";
    case "Task":
    case "Agent":
      return `Asked a helper: ${line(input.description, 60)}`;
    default:
      return `Used ${name}`;
  }
}

/** What a tool returned, shortly, for the item's detail. */
function resultText(content: unknown): string {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part: Message) => (part?.type === "text" ? part.text : "")).join("\n") : "";
  const trimmed = text.trim();
  return trimmed.length > 300 ? `${trimmed.slice(0, 299)}…` : trimmed;
}

export function claudeDriver(options: ClaudeOptions = {}): AgentDriver {
  return {
    title: "Claude Code",
    start(start, sink) {
      const [program, ...first] = options.command ?? [claudePath()];
      const args = [
        ...first,
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool", "stdio",
        "--permission-mode", "acceptEdits",
        "--allowedTools", "Bash(omg:*)", "Bash(ohmygame:*)",
        // Its multiple-choice questions need their own card; until then it asks in its reply.
        "--disallowedTools", "AskUserQuestion",
        "--append-system-prompt", INSTRUCTIONS,
        ...(start.resume ? ["--resume", start.resume] : []),
      ];
      const child = spawn(program!, args, { cwd: start.cwd, env: { ...process.env, ...start.env }, stdio: ["pipe", "pipe", "pipe"] });
      return new ClaudeSession(child, program!, start.cwd, sink);
    },
  };
}

class ClaudeSession {
  readonly #child: ChildProcess;
  readonly #sink: DriverSink;
  readonly #cwd: string;
  /** Titles of tool calls by id, to report them done. */
  readonly #tools = new Map<string, string>();
  /** Messages whose text was streamed. Their complete copy counts blocks differently (no thinking), so it is skipped whole. */
  readonly #streamed = new Set<string>();
  #message = "";
  #busy = false;
  #stopping = false;
  #closing = false;
  #requests = 0;
  #stderr = "";
  readonly #exited: Promise<void>;

  constructor(child: ChildProcess, program: string, cwd: string, sink: DriverSink) {
    this.#child = child;
    this.#sink = sink;
    this.#cwd = cwd;
    child.stdin!.on("error", () => {});
    child.stderr!.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString()).slice(-2_000);
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (!line.trim()) return;
      let message: Message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      this.#handle(message);
    });
    let failed = false;
    this.#exited = new Promise((resolve) => {
      child.once("error", (cause) => {
        failed = true;
        sink.exited(`Could not run Claude Code (${program}): ${cause.message}. Install it, or set OMG_CLAUDE to where it is.`);
        resolve();
      });
      child.once("exit", (code, signal) => {
        if (failed) return;
        if (!this.#closing) {
          const said = this.#stderr.trim().split("\n").slice(-3).join(" ");
          sink.exited(`Claude Code quit (${code ?? signal})${said ? `: ${said}` : "."}`);
        } else sink.exited();
        resolve();
      });
    });
    this.#write({ type: "control_request", request_id: this.#id(), request: { subtype: "initialize" } });
  }

  send(text: string): void {
    this.#busy = true;
    this.#stopping = false;
    this.#write({ type: "user", message: { role: "user", content: text } });
  }

  stop(): void {
    if (!this.#busy || this.#stopping) return;
    this.#stopping = true;
    this.#write({ type: "control_request", request_id: this.#id(), request: { subtype: "interrupt" } });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#child.stdin!.end();
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), STOP_GRACE_MS);
    this.#child.kill("SIGTERM");
    await this.#exited;
    clearTimeout(timer);
  }

  #id(): string {
    return `omg-${++this.#requests}`;
  }

  #write(message: Message): void {
    if (this.#child.stdin!.writable) this.#child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  #handle(message: Message): void {
    switch (message.type) {
      case "system":
        if (message.subtype === "init" && typeof message.session_id === "string") this.#sink.session(message.session_id);
        return;
      case "stream_event": {
        const event = message.event ?? {};
        if (event.type === "message_start") this.#message = event.message?.id ?? "";
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
          this.#streamed.add(this.#message);
          this.#sink.text(`${this.#message}:${event.index}`, event.delta.text);
        }
        return;
      }
      case "assistant": {
        const content: Message[] = Array.isArray(message.message?.content) ? message.message.content : [];
        content.forEach((block, index) => {
          // Without partial messages, the whole text arrives here only.
          if (block.type === "text" && block.text && !this.#streamed.has(message.message?.id)) this.#sink.text(`${message.message?.id}:${index}`, block.text);
          if (block.type === "tool_use") {
            const title = describeTool(block.name, block.input ?? {}, this.#cwd);
            this.#tools.set(block.id, title);
            this.#sink.tool(block.id, title, "running");
          }
        });
        return;
      }
      case "user": {
        const content: Message[] = Array.isArray(message.message?.content) ? message.message.content : [];
        for (const block of content)
          if (block.type === "tool_result" && this.#tools.has(block.tool_use_id))
            this.#sink.tool(block.tool_use_id, this.#tools.get(block.tool_use_id)!, block.is_error ? "failed" : "done", resultText(block.content) || undefined);
        return;
      }
      case "control_request":
        void this.#answer(message);
        return;
      case "result": {
        this.#busy = false;
        const stopped = this.#stopping;
        this.#stopping = false;
        if (stopped) return this.#sink.ended({ stopped: true });
        if (message.subtype === "success" && !message.is_error) return this.#sink.ended({});
        const said = typeof message.result === "string" && message.result ? message.result : Array.isArray(message.errors) ? message.errors.join(" ") : "";
        return this.#sink.ended({ error: said || `Claude Code ended the turn: ${message.subtype}.` });
      }
    }
  }

  async #answer(message: Message): Promise<void> {
    const request: Message = message.request ?? {};
    const reply = (response: Message) => this.#write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
    if (request.subtype !== "can_use_tool") {
      this.#write({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: `OhMyGame doesn't handle ${request.subtype}.` } });
      return;
    }
    const input: Message = request.input ?? {};
    const suggestions: unknown[] = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [];
    const title = describeTool(request.tool_name, input, this.#cwd).replace(/^Ran /, "Run ").replace(/^Wrote /, "Write ").replace(/^Edited /, "Edit ").replace(/^Read /, "Read ").replace(/^Used /, "Use ");
    const detail = typeof request.description === "string" && request.description !== title ? request.description : undefined;
    const answer = await this.#sink.confirm({ title, ...(detail ? { detail } : {}), always: suggestions.length > 0 });
    if (answer === "no") return reply({ behavior: "deny", message: "The person said no." });
    reply({ behavior: "allow", updatedInput: input, ...(answer === "always" ? { updatedPermissions: suggestions } : {}) });
  }
}
