// How the chat module talks to one coding agent. A driver starts the agent's own process for a chat and
// translates its protocol (Claude Code's stream-json, Codex's app-server, Pi's rpc, ACP) into these calls; it runs
// no model and no tool loop of its own (H9).
import type { McpForAgent } from "../mcp/module.ts";
import type { ChildProcess } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { envValue, execProgram, killProcessTree, type Message, onPath, programIn, readRecords, recordLine, runnable, snapshotDescendantGroups } from "../core/process.ts";
import { createTerminalLineStream, redactSecrets, sanitizeTerminalText, sliceHead, sliceTail, type TerminalLineStream } from "../core/redact.ts";
import type { AgentLimit, ChatAnswer, ChatCommand, ChatErrorDiagnostics, ChatHelperProgress, ChatModel, ChatPermissionMode, ChatQuestion, ChatQuestionAnswers, ChatStep, ChatTodo, ChatUsage } from "@omg/protocol";
import { imageMime } from "../image/picture.ts";
import { relativePath, shownPath } from "../core/relative.ts";

/** What a driver reports while a chat's agent runs. */
export interface DriverSink {
  /** The agent's own id for this conversation, to resume it later. */
  session(id: string): void;
  /**
   * Optional: the agent's own mark for the turn running, to go back to it later (`StartOptions.fork`): what the
   * driver's `forks` says. The last one a turn reports is kept.
   */
  mark?(mark: string): void;
  /** More text for the agent's reply `item` (an id the driver picks, unique in the chat). */
  text(item: string, delta: string): void;
  /**
   * A tool call started or changed; `title` is one line a person reads, `step` the same for a page to word. `detail`:
   * what it returned, whole: the engine shortens it, and finds the project's files it names.
   */
  tool(item: string, title: string, status: "running" | "done" | "failed", detail?: string, step?: ChatStep): void;
  /**
   * Optional: ephemeral live progress for a running helper tool (`item` matching `tool()`), never written to `.jsonl`.
   * Pass `null` to clear any active progress early; settling the tool item or ending the turn also clears it.
   */
  helperProgress?(item: string, progress: ChatHelperProgress | null): void;
  /** Optional: the plan a turn in plan mode proposes (Markdown), as an item of its own (`item` as for `text`). */
  plan?(item: string, text: string): void;
  /** Optional: the agent's to-do list, whole, each time it changes; one `item` a turn. */
  todos?(item: string, todos: ChatTodo[]): void;
  /** Needs a person's yes; resolves with the answer, or "no" if the turn is stopped first. */
  /**
   * `key` says exactly what is asked, from the agent's own request (the whole command, the tool and its file), never
   * from what a person reads: "always" can only be offered with one, and covers what has the same key.
   * `explicit`: requires direct human confirmation (never auto-approved in `auto` or `bypass`, never saved as `always`).
   */
  confirm(request: { title: string; detail?: string; always: boolean; key?: string; step?: ChatStep; explicit?: boolean }): Promise<ChatAnswer>;
  /**
   * The agent's questions with choices: resolves with the person's answers, or undefined when they skip them or the
   * turn stops first. `async`: non-blocking question emitted while the turn keeps running (skips auto-answer timer).
   * `explicit`: requires direct human answers (skips `chat.answerAfter` auto-answering).
   */
  questions(questions: ChatQuestion[], options?: { async?: boolean; explicit?: boolean }): Promise<ChatQuestionAnswers | undefined>;
  /**
   * Optional: the agent's request to its model failed and it will try again by itself, as `message` says (the
   * attempt, and the provider's words). One `item` a turn, said again for each try, until the turn goes on or ends.
   */
  retrying?(item: string, message: string): void;
  /** Optional: the account's usage limits as the agent reported them; each by `id`, replacing what it said before. */
  limits?(limits: AgentLimit[]): void;
  /**
   * The turn ended: by itself, stopped, or failed with `error` (what to tell the person); `usage` when the agent said
   * what it spent; `signedOut` when it failed because the program isn't signed in; `diagnostics` for structured
   * upstream failure metadata.
   */
  ended(outcome: { stopped?: boolean; error?: string; usage?: ChatUsage; signedOut?: boolean; diagnostics?: ChatErrorDiagnostics }): void;
  /** The process is gone; `error` when it wasn't asked to go. */
  exited(error?: string): void;
}

export type { AgentLimit };

/** The person's message, as a driver gets it. */
export interface UserMessage {
  text: string;
  /** The person's own text before implicit context, handoff, or interrupted notices are appended. */
  rawText?: string;
  /** Pictures sent with it, absolute paths inside the project. */
  images: string[];
  /** Other files sent with it, absolute paths inside the project: the agent is told where they are, to read as it needs. */
  files?: string[];
  /** Folders sent with it, absolute paths, inside the project or not: not copied, the agent is told where they are. */
  folders?: string[];
  /** The model for this turn and later ones, by the agent's id; the one it has when absent. */
  model?: string;
  /** A turn in plan mode (a driver that `plans`): the agent reads and plans, changes nothing, and proposes a plan. */
  plan?: boolean;
  /** How hard the model thinks for this turn and later ones, one of the model's `efforts`; the agent's own when absent. */
  effort?: string;
  /** Speed tier for this turn and later ones (one of the model's `speeds`, or `"standard"`); the agent's own when absent. */
  speed?: string;
  /** Permission mode for this turn and later ones; absent keeps the session's current mode. */
  permission?: ChatPermissionMode;
}

/** A model's effort levels as an agent listed them (`ChatModel.efforts`): only when there is a choice. */
export function effortsOf(levels: unknown): { efforts?: string[] } {
  const efforts = Array.isArray(levels) ? [...new Set(levels.filter((level): level is string => typeof level === "string" && /^[a-z]{1,20}$/.test(level)))] : [];
  return efforts.length > 1 ? { efforts } : {};
}

/** A running agent process for one chat. */
export interface DriverSession {
  /** Starts a turn with the person's message. */
  send(message: UserMessage): void;
  /** Stops the current turn; the process stays for the next message. */
  stop(): void;
  /**
   * Optional: adds a message to the turn running, for the agent to read between its steps, without stopping it.
   * Calls `accepted` synchronously on the agent's acceptance reply before later records in the same read are handled.
   * Resolves false when the agent refused it (the turn had ended), so it goes as a turn of its own.
   */
  steer?(message: UserMessage, accepted?: () => void): Promise<boolean>;
  /** Optional: updates the session's native permission mode live without restarting. */
  setPermission?(mode: ChatPermissionMode): void;
  /** Optional: `/` commands reported by this live session (waits briefly if the session just opened). */
  commands?(): Promise<ChatCommand[] | undefined>;
  /** Optional: confirmed token spend accumulated during the active turn, for forced-stop or exit recovery without RPCs. */
  pendingUsage?(): ChatUsage | undefined;
  /** Ends the process. */
  close(): Promise<void>;
}

export interface StartOptions {
  /** The project folder; the agent works here. */
  cwd: string;
  /** The agent's session to resume, from an earlier `session()`. */
  resume?: string;
  /** Conversation summary appended once if `resume` fails and the driver falls back to a fresh session. */
  fallbackHandoff?: () => string;
  /**
   * Instead of `resume`: a new session made from `session`'s conversation, which then reports its own `session()`.
   * Kept through the turn marked `through` (a driver that `forks: "through"`), or up to before the turn marked
   * `before` (`forks: "before"`); the whole conversation when neither is given.
   */
  fork?: { session: string; through?: string; before?: string };
  /** Added to the agent's environment. */
  env: Record<string, string>;
  /** Claude Code only: report OhMyGame as the client for this chat. */
  identifyAsOhMyGame?: boolean;
  /** The model to start with, by the agent's id; its default when absent. */
  model?: string;
  /** Starting permission mode mapped onto the agent's native permission/sandbox system. */
  permission?: ChatPermissionMode;
  /** Returns the current set of OhMyGame MCP tool names (catalog entries exposed to agents), so drivers bypass agent prompts for them. */
  ohmygameTools?: () => ReadonlySet<string>;
  /**
   * The Skill folders the agent gets here (skills/library.ts `sessionSkills`): OhMyGame's own, the ones for every
   * project and the project's `.agents/skills`. A driver passes them as its agent takes Skills, copying what it must
   * into `staging`, a folder of its own made again each start.
   */
  skills?: { folders: string[]; staging: string };
  /**
   * The MCP servers the person added for agents (mcp/module.ts), with their values: a driver hands them to its
   * agent for this process only, the values through the environment, never its argument list.
   */
  mcp?: McpForAgent[];
  /** The person's own instructions for every agent (`chat.instructions`), added after OhMyGame's (`withInstructions`). */
  instructions?: string;
  /** Installed plugins with agent-usable commands, added to OhMyGame's instructions (`withInstructions`). */
  plugins?: string;
  /** Studio authoring context (e.g. Plugin Studio), injected right before the person's own instructions. */
  studio?: string;
  /** ACP only: refresh instructions once on a resumed session (e.g. after updating the workspace authoring Skill). */
  refreshInstructions?: boolean;
}

/** A wait folded into generation details must not hide other commands in the same shell. */
export function shellStep(command: string): ChatStep {
  const line = command.replace(/\\\n/g, " ").replace(/\s+/g, " ").trim();
  const step: ChatStep = { action: "command", ...(line ? { target: line.slice(0, 300) } : {}) };
  const ids = /^omg job wait ((?:[a-f0-9-]{36} )*[a-f0-9-]{36})(?: 2>&1)?(?: \| tail (?:-n |-)\d+)?$/.exec(line);
  if (ids) step.waitForJobs = ids[1]!.split(" ");
  return step;
}

/** Shared title and structured step for conversation context compaction across all chat drivers (Codex, Claude Code, Pi, ACP). */
export const COMPACTION_TITLE = "Summarized the conversation to free up context";
export const COMPACTION_STEP: ChatStep = { action: "other", name: "context_compaction" };

/** Keep only job ids from a wait, never arbitrary MCP arguments. */
export function mcpStep(server: string, name: string, args?: Message): ChatStep {
  const step: ChatStep = { action: "mcp", server, name };
  if (server === "ohmygame" && name === "job_wait") {
    const ids = args?.job_ids ?? [args?.job_id];
    if (Array.isArray(ids) && ids.length && ids.every((id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id))) step.waitForJobs = ids;
  }
  return step;
}

/** OhMyGame's instructions (with installed plugins and Studio authoring context, if any) and the person's own after them, as the agent gets them. */
export function withInstructions(base: string, start: Pick<StartOptions, "instructions" | "plugins" | "studio">): string {
  const engine = [base, start.plugins?.trim(), start.studio?.trim()].filter(Boolean).join("\n\n");
  return start.instructions?.trim() ? `${engine}\n\nThe person's own instructions for you:\n${start.instructions.trim()}` : engine;
}

export interface AgentAuth {
  signedIn: boolean;
  /** Signed-in account label when the agent's CLI reports one (e.g. email or org). */
  account?: string;
  /** Auth method or plan label when the agent's CLI reports one (e.g. "Max", "ChatGPT", "API key"). */
  detail?: string;
}

export interface AgentDriver {
  /** Shown in the UI, e.g. "Claude Code". */
  title: string;
  /** What Next adds to the agent's own system prompt (`chat_instructions` shows it); the agent's own prompt isn't known. */
  instructions?: string;
  /** Its sessions have `steer`: a message sent now goes into the turn running rather than stopping it. */
  steers?: boolean;
  /** It has a plan mode: a message with `plan` makes a turn that only plans, reported with the sink's `plan`. */
  plans?: boolean;
  /**
   * How it goes back in a conversation (`StartOptions.fork`), with the marks its sessions report: "through" a turn
   * (its mark is where the turn ended: Claude Code, Codex) or to "before" one (its mark is the person's message: Pi).
   * Absent: it can't, and a chat that goes back starts a new session told what was said.
   */
  forks?: "through" | "before";
  /** Reads the provider keys given in Settings when it starts (Pi): a changed key means starting it again. */
  providerKeys?: boolean;
  /** Reaches OhMyGame through the `omg mcp` stdio bridge rather than running `omg` in its shell (Codex, ACP). */
  usesMcp?: boolean;
  start(options: StartOptions, sink: DriverSink): DriverSession;
  /** The models the agent offers this person, asked without a model request (so without cost). */
  models(options: Omit<StartOptions, "resume" | "fork" | "model"> & { signal?: AbortSignal }): Promise<ChatModel[]>;
  /**
   * Optional: the `/` commands that work in a chat in `options.cwd`, asked without a model request. A message that
   * starts with `/<name>` runs one; the driver passes it as its agent takes it.
   */
  commands?(options: Omit<StartOptions, "resume" | "fork" | "model"> & { signal?: AbortSignal }): Promise<ChatCommand[]>;
  /**
   * Optional: the person's subscription windows (5-hour, weekly), asked without a model request; empty when the
   * account has none (signed in with an API key).
   */
  limits?(options: Omit<StartOptions, "resume" | "fork" | "model">): Promise<AgentLimit[]>;
  /** Whether its program is on this computer; asked each time, so installing one needs no restart. Absent: always. */
  installed?(): boolean;
  /** Where its program is (`OMG_<AGENT>`, else found on the PATH): one a person can point elsewhere in Settings. */
  program?(): string;
  /** Plugin name contributing this agent, when declared by an ACP agent plugin. */
  plugin?: string;
  /** Optional custom plugin icon (`data:` URL) from the contributing plugin manifest. */
  icon?(): Promise<string | undefined>;
  /** How a person gets it: the official install command, the page that explains it, and how to sign in after. */
  install?: AgentInstall;
  /** The installed version as the program says it (`--version`); undefined when it can't tell. */
  version?(): Promise<string | undefined>;
  /**
   * Whether its program is signed in (and which account/method, when reported), as the program itself says (no model
   * request; its credential files are never read); undefined when it can't tell. Signed out, it still runs OhMyGame's
   * models through the engine's gateway.
   */
  auth?(): Promise<AgentAuth | undefined>;
  /**
   * One short answer to `prompt` from the agent's model, with no tools, no project and nothing kept: for a plugin's
   * `ai_answer`. Throws when the program fails or `signal` aborts it.
   */
  answer?(options: AnswerOptions): Promise<string>;
}

export interface AnswerOptions {
  prompt: string;
  /**
   * An empty folder of the engine's to run in, so no project's notes are read. The same one each time: Claude Code
   * keeps a folder of its own for every folder it runs in.
   */
  cwd: string;
  /** Added to the agent's environment. */
  env: Record<string, string>;
  signal: AbortSignal;
}

/**
 * Runs `program` once in `options.cwd` with stdin closed, and resolves with what `read` makes of its output and of
 * `out`, a file of its own there that is removed after.
 */
export async function runOnce(
  program: string,
  args: (out: string) => string[],
  options: Omit<AnswerOptions, "env"> & { title: string; env: NodeJS.ProcessEnv },
  read: (stdout: string, out: string) => Promise<string> | string,
): Promise<string> {
  await mkdir(options.cwd, { recursive: true });
  const out = path.join(options.cwd, `answer-${randomBytes(6).toString("hex")}.txt`);
  try {
    const ran = await execProgram(program, args(out), { cwd: options.cwd, env: { ...process.env, ...options.env }, signal: options.signal }).catch((cause: Error) => {
      throw new Error(`${options.title} couldn't answer: ${cause.message}`);
    });
    if (ran.code !== 0) throw new Error(`${options.title} couldn't answer: ${(ran.stderr.trim().split("\n").at(-1) ?? "") || `it exited with ${ran.code ?? "a signal"}`}`);
    return await read(ran.stdout, out);
  } finally {
    await rm(out, { force: true });
  }
}

/** The first line `program ...args` prints, for a version; undefined if it fails or takes over 5 seconds. */
export async function programVersion(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const ran = await execProgram(program, args, { timeout: 5000, env }).catch(() => undefined);
  const line = ran?.code === 0 ? ran.stdout.split("\n").find((each) => each.trim())?.trim() : undefined;
  return line ? line.slice(0, 80) : undefined;
}

/** What `program args` prints, stdout then stderr, and whether it exited 0; undefined when it couldn't run in 10 s. */
export async function programOutput(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ text: string; ok: boolean } | undefined> {
  const ran = await execProgram(program, args, { timeout: 10_000, env }).catch(() => undefined);
  return ran && ran.code !== null ? { text: `${ran.stdout}\n${ran.stderr}`, ok: ran.code === 0 } : undefined;
}

/**
 * Why an agent's program didn't start, said as what to do: not there (ENOENT), with its install and sign-in commands;
 * else the system's reason. `setting` is the OMG_… variable that points at it.
 */
export function couldNotRun(title: string, program: string, cause: Error, install: AgentInstall | undefined, setting: string): string {
  if ((cause as NodeJS.ErrnoException).code === "ENOENT")
    return `${title} isn't installed on this computer.${install ? ` Install it with \`${install.command}\` and sign in with \`${install.signIn}\`, or set ${setting} to where it is.` : ` Set ${setting} to where it is.`}`;
  return `Could not run ${title} (${program}): ${cause.message}. Install it, or set ${setting} to where it is.`;
}

export interface AgentInstall {
  command: string;
  url: string;
  signIn: string;
  /** Plain terminal command to update an installed standalone CLI (no shell pipes or quotes). */
  update?: string;
}

/** Whether `program` lives inside a desktop app bundle whose updates are managed by the app / OS store. */
function isDesktopBundledProgram(program: string): boolean {
  const normalized = program.replaceAll("\\", "/").toLowerCase();
  return /\/windowsapps\/openai\.codex_/i.test(normalized) || normalized.includes("/codex.app/") || normalized.includes("/claude/claude-code/");
}

/**
 * Plain terminal command to update an agent's active CLI binary, adapted to the detected package manager.
 * Returns undefined for desktop-app-bundled binaries (updated by their host app / Store) or agents without a plain update command.
 */
export function agentUpdateCommand(agent: string, program: string | undefined, install: AgentInstall | undefined): string | undefined {
  if (!program || !install?.update || isDesktopBundledProgram(program)) return undefined;
  let resolved = program;
  try {
    resolved = realpathSync(program);
  } catch {
    // Keep the reported path when not resolvable (e.g. unit tests with virtual paths).
  }
  const normalized = resolved.replaceAll("\\", "/").toLowerCase();
  if (isDesktopBundledProgram(normalized)) return undefined;
  if (agent === "codex") {
    if (normalized.includes("/cellar/") || normalized.includes("/caskroom/")) return "brew upgrade codex";
    if (normalized.includes("/scoop/")) return "scoop update codex";
  }
  const npmPrefix = "npm install -g ";
  if (install.update.startsWith(npmPrefix)) {
    const pkg = install.update.slice(npmPrefix.length);
    if (normalized.includes("/.bun/")) return `bun add -g ${pkg}`;
    if (normalized.includes("/pnpm/")) return `pnpm add -g ${pkg}`;
  }
  return install.update;
}

/** Whether `findProgram` found a runnable executable rather than falling back to a bare name or non-executable path. */
export const isFound = (program: string): boolean => path.isAbsolute(program) && runnable(program);

/** The person's home folder from `env` (`USERPROFILE` on Windows, `HOME` elsewhere), else `os.homedir()`. */
export function homeDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return envValue(env, platform === "win32" ? "USERPROFILE" : "HOME", platform) || os.homedir();
}

/** Subdirectories of `parent`, newest version name first; empty when `parent` is absent or unreadable. */
export function versionedSubdirs(parent: string): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((name) => path.join(parent, name));
  } catch {
    return [];
  }
}

/**
 * An agent's program: `override` (an `OMG_…` setting), else the PATH (merged with the user's live registry or login
 * shell PATH when searching `process.env`), else common installer folders, then lazy agent-specific fallbacks (`more`).
 * The bare name when none is there.
 */
export function findProgram(
  name: string,
  override: string | undefined,
  more: readonly string[] | (() => readonly string[]) = [],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  // On Windows `OMG_CLAUDE=C:\…\claude` names claude.cmd or claude.exe as well.
  if (override) return programIn(path.dirname(override), path.basename(override), env, platform) ?? override;
  const home = homeDir(env, platform);
  const localAppData = envValue(env, "LOCALAPPDATA", platform);
  const appData = envValue(env, "APPDATA", platform);
  const extra = [
    path.join(home, ".local/bin"),
    path.join(home, ".opencode/bin"),
    path.join(home, ".bun/bin"),
    path.join(home, ".volta/bin"),
    path.join(home, ".cargo/bin"),
    ...(platform === "win32"
      ? [
          localAppData ? path.join(localAppData, name, "bin") : "",
          appData ? path.join(appData, "npm") : "",
          localAppData ? path.join(localAppData, "pnpm") : "",
          path.join(home, "scoop/shims"),
          localAppData ? path.join(localAppData, "Microsoft/WinGet/Links") : "",
        ]
      : [path.join(home, ".local/share/pnpm"), "/opt/homebrew/bin", "/usr/local/bin"]),
  ];
  const accept = (file: string) => runnable(file, env, platform);
  const found = onPath(name, env, { extra, accept, platform });
  if (found) return found;
  for (const folder of typeof more === "function" ? more() : more) {
    if (!folder) continue;
    const candidate = programIn(folder, name, env, platform);
    if (candidate && accept(candidate)) return candidate;
  }
  return name;
}

/** Picture types a chat takes, by extension; what agents' image inputs accept. */
export const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
/** Picture MIME type: prefers the file's real magic bytes when given, falling back to its extension. */
export const imageType = (file: string, bytes?: Uint8Array): string => (bytes ? imageMime(bytes) : undefined) ?? IMAGE_TYPES[path.extname(file).toLowerCase()] ?? "image/png";

/** Built-in slash control commands whose text must stay clean of implicit appended context (design doc, canvas, handoff). */
const SLASH_CONTROL_COMMANDS = new Set(["compact", "review", "context", "usage", "init"]);
export function isSlashControlCommand(text: string, agent?: string): boolean {
  const match = /^\/(\S+)(?:\s|$)/.exec(text.trim());
  if (!match) return false;
  const name = match[1]!.toLowerCase();
  return SLASH_CONTROL_COMMANDS.has(name) || (agent === "codex" && name === "goal");
}

/** Prepends a fallback plan-mode note to `text`, or appends it after a leading `/<command>` so slash parsers still match offset 0. */
export function withPlanNote(text: string, note: string): string {
  if (!/^\s*\/\S+/.test(text)) return note + text;
  // Bare `/cmd` needs a space before `\n\n` so space-delimited slash parsers (such as Pi's `/skill:name`)
  // still isolate the command token cleanly.
  const sep = /^\s*\/\S+$/.test(text) ? " \n\n" : "\n\n";
  return `${text}${sep}${note.trimEnd()}`;
}

const VIDEO_ATTACHMENT = /\.(?:mp4|mov|webm|mkv|avi|m4v)$/i;

/** Said after the person's text, so the agent knows where what came with it is and can use it as files. */
export function attachedNote(message: Pick<UserMessage, "images" | "files" | "folders">, cwd: string): string {
  const where = (files: string[]) => files.map((file) => relativePath(cwd, file)).join(", ");
  const files = message.files ?? [];
  const folders = message.folders ?? [];
  const hasVideo = files.some((file) => VIDEO_ATTACHMENT.test(file));
  return (
    (message.images.length ? `\n\n(${message.images.length === 1 ? "A picture is" : `${message.images.length} pictures are`} attached, saved in the project at ${where(message.images)}.)` : "") +
    (files.length
      ? `\n\n(${files.length === 1 ? "A file is" : `${files.length} files are`} attached, saved in the project at ${where(files)}. Read them as you need.${hasVideo ? " Keep any temporary extracted video frames in .tmp/ and never print raw base64 media to stdout." : ""})`
      : "") +
    (folders.length ? `\n\n(${folders.length === 1 ? "A folder is" : `${folders.length} folders are`} attached, not copied: ${folders.map((folder) => shownPath(cwd, folder)).join(", ")}. Read what you need from ${folders.length === 1 ? "it" : "them"}.)` : "")
  );
}

/**
 * An agent's questions as a chat shows them, from Claude Code's `AskUserQuestion` input (`claude`: ids are their
 * place, any question takes the person's own answer) or Codex's `requestUserInput` params (`codex`: its ids, its own
 * answer only where `isOther` says or there are no options). Undefined when they can't be shown as they are: none or
 * more than four, a question with no words, repeated ids or options, or one asking for a secret.
 */
export function agentQuestions(value: unknown, agent: "claude" | "codex"): ChatQuestion[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return undefined;
  const questions: ChatQuestion[] = [];
  for (const [index, raw] of value.entries()) {
    const question = raw as Record<string, unknown> | null;
    if (!question || typeof question !== "object" || typeof question.question !== "string" || !question.question.trim() || question.isSecret === true) return undefined;
    const id = agent === "claude" ? String(index) : question.id;
    if (typeof id !== "string" || !id.trim() || id.length > 80) return undefined;
    const rawOptions = question.options ?? [];
    if (!Array.isArray(rawOptions) || rawOptions.length > 20) return undefined;
    const options: ChatQuestion["options"] = [];
    for (const option of rawOptions as Record<string, unknown>[]) {
      if (typeof option?.label !== "string" || !option.label.trim() || option.label.length > 2000) return undefined;
      options.push({ label: option.label, ...(typeof option.description === "string" && option.description ? { description: option.description } : {}) });
    }
    if (new Set(options.map((option) => option.label)).size !== options.length) return undefined;
    questions.push({
      id,
      question: question.question,
      ...(typeof question.header === "string" && question.header.trim() ? { header: question.header } : {}),
      options,
      ...(agent === "claude" && question.multiSelect === true ? { multiple: true } : {}),
      other: agent === "claude" || !options.length || question.isOther === true,
    });
  }
  // Claude Code takes the answers by the question's words, Codex by its id.
  if (new Set(questions.map((question) => (agent === "claude" ? question.question : question.id))).size !== questions.length) return undefined;
  return questions;
}

/** A stuck agent is ended this long after it was asked to stop. */
const STOP_GRACE_MS = 3_000;
const REQUEST_TIMEOUT_MS = 60_000;
const EXIT_DRAIN_MS = 250;
const STDOUT_EOF_GRACE_MS = 100;

/** Last few non-empty lines of process output, ANSI-stripped and secret-redacted, for error diagnostics. */
export function diagnosticTail(text: string, maxLines = 3, maxChars = 400): string {
  const clean = redactSecrets(sanitizeTerminalText(text));
  const joined = clean
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-maxLines)
    .join(" ");
  return joined.length > maxChars ? `${sliceHead(joined, maxChars - 1)}…` : joined;
}

/**
 * An agent's process, spoken to in JSON records a line each way. It keeps the end of what the agent says on stderr
 * and non-JSON stdout, says once why it couldn't start or quit (or nothing, when it was closed), and fails pending
 * or subsequent requests immediately once the process or its output closes.
 */
export class AgentProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
  readonly #title: string;
  readonly #pending = new Map<string | number, { resolve(result: Message): void; reject(error: Error): void }>();
  readonly #stdoutTail: () => string;
  #closing = false;
  readonly #stderrLines: string[] = [];
  readonly #stderr: TerminalLineStream;
  #stdoutText = "";
  #exitReason: string | undefined;
  #stdoutEnded = false;
  #stdoutEndTimer: NodeJS.Timeout | undefined;

  constructor(child: ChildProcess, options: { title: string; notRun(cause: Error): string; record(record: Message): void; exited(why?: string): void }) {
    this.child = child;
    this.#title = options.title;
    this.#stderr = createTerminalLineStream({
      maxLineChars: 2_000,
      onLine: (line) => {
        if (!line.trim()) return;
        this.#stderrLines.push(line);
        if (this.#stderrLines.length > 32) this.#stderrLines.shift();
      },
    });
    child.stdin!.on("error", () => {});
    child.stderr!.on("error", () => {});
    child.stderr!.on("data", (chunk: Buffer) => {
      this.#stderr.push(chunk);
    });
    child.stderr!.on("end", () => {
      this.#stderr.flush();
    });
    const reader = readRecords(child.stdout!, options.record, {
      onText: (line) => {
        this.#stdoutText = sliceTail(`${this.#stdoutText}\n${line}`, 2_000);
      },
      onError: (cause) => {
        const msg = cause instanceof Error ? cause.message : String(cause);
        this.#stderr.push(Buffer.from(`${this.#title} protocol error: ${msg}\n`));
        console.error(`[${new Date().toISOString()}] ${this.#title} protocol record error: ${msg}`);
      },
      onEnd: () => {
        this.#stdoutEnded = true;
        if (this.#closing || this.#exitReason || !this.#pending.size) return;
        this.#stdoutEndTimer = setTimeout(() => {
          this.#stdoutEndTimer = undefined;
          if (!this.#closing && !this.#exitReason && this.#pending.size) this.#failPending(this.#closedOutputReason());
        }, STDOUT_EOF_GRACE_MS);
        this.#stdoutEndTimer.unref();
      },
    });
    this.#stdoutTail = () => reader.tail();
    let settled = false;
    let exitDrainTimer: NodeJS.Timeout | undefined;
    this.exited = new Promise((resolve) => {
      const finish = (why?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(exitDrainTimer);
        clearTimeout(this.#stdoutEndTimer);
        this.#stdoutEndTimer = undefined;
        this.#exitReason = why ?? `${this.#title} stopped.`;
        this.#failPending(this.#exitReason);
        options.exited(why);
        resolve();
      };
      const onClosed = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.#closing) return finish();
        const said = this.#diagnosticTail();
        finish(`${this.#title} quit (${code ?? signal})${said ? `: ${said}` : "."}`);
      };
      child.once("error", (cause) => finish(options.notRun(cause)));
      child.once("close", onClosed);
      child.once("exit", (code, signal) => {
        if (settled) return;
        // Intentional shutdown needs no stderr drain; unexpected exits wait briefly for `close` so trailing output drains.
        if (this.#closing) return finish();
        exitDrainTimer = setTimeout(() => onClosed(code, signal), EXIT_DRAIN_MS);
        exitDrainTimer.unref();
      });
    });
  }

  get closing(): boolean {
    return this.#closing;
  }

  write(record: Message): void {
    if (this.child.stdin!.writable) this.child.stdin!.write(recordLine(record));
  }

  /** Writes `record` and waits for `settle(id)`; `what` names it if the agent doesn't answer in time (0: no limit). */
  request(id: string | number, record: Message, what: string, timeout = REQUEST_TIMEOUT_MS, onReply?: (result: Message) => void): Promise<Message> {
    if (this.#exitReason) return Promise.reject(new Error(this.#exitReason));
    if (this.#stdoutEnded) return Promise.reject(new Error(this.#closedOutputReason()));
    if (!this.child.stdin?.writable) return Promise.reject(new Error(`${this.#title} couldn't take ${what}: its input is closed.`));
    return new Promise((resolve, reject) => {
      const timer = timeout
        ? setTimeout(() => {
            this.#pending.delete(id);
            const said = this.#diagnosticTail();
            reject(new Error(`${this.#title} didn't answer ${what}${said ? `: ${said}` : ""}`));
          }, timeout)
        : undefined;
      timer?.unref();
      this.#pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          try {
            onReply?.(result);
            resolve(result);
          } catch (cause) {
            reject(cause);
          }
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.write(record);
    });
  }

  /** The agent's answer to request `id`: an error, or its result. */
  settle(id: string | number, error: Error | undefined, result?: Message): void {
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    if (error) pending?.reject(error);
    else pending?.resolve(result ?? {});
  }

  /** Closes its input and waits for it to end; `kill` ends it at once too, else only when it hasn't ended in a while. */
  async close(kill = true): Promise<void> {
    this.#closing = true;
    clearTimeout(this.#stdoutEndTimer);
    this.#stdoutEndTimer = undefined;
    if (kill) {
      this.child.stdin!.end();
      await killProcessTree(this.child, { graceMs: STOP_GRACE_MS });
      await Promise.race([
        this.exited,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          timer.unref();
        }),
      ]);
      this.child.stdout?.destroy();
      this.child.stderr?.destroy();
      return;
    }
    const earlier = this.child.pid ? await snapshotDescendantGroups(this.child) : undefined;
    this.child.stdin!.end();
    let forced: Promise<void> | undefined;
    const timer = setTimeout(() => {
      forced = killProcessTree(this.child, { ...(earlier ? { earlier } : {}), force: true });
    }, STOP_GRACE_MS);
    timer.unref();
    await this.exited;
    clearTimeout(timer);
    if (forced) {
      // On Windows or with detached descendants, the process-tree stop can outlive the agent's wrapper.
      await forced;
    } else if (this.child.pid) {
      // Even after a graceful leader exit, clean up any lingering descendants in its tree or captured groups.
      await killProcessTree(this.child, { ...(earlier ? { earlier } : {}), graceMs: STOP_GRACE_MS });
    }
  }

  #diagnosticTail(): string {
    const stderrText = [...this.#stderrLines, this.#stderr.peekPending()].filter(Boolean).join("\n");
    return diagnosticTail(stderrText) || diagnosticTail(`${this.#stdoutText}\n${this.#stdoutTail()}`);
  }

  #closedOutputReason(): string {
    const said = this.#diagnosticTail();
    return `${this.#title} closed output without answering${said ? `: ${said}` : "."}`;
  }

  #failPending(reason: string): void {
    for (const { reject } of this.#pending.values()) reject(new Error(reason));
    this.#pending.clear();
  }
}

/** Shared opening told to every in-chat agent driver: project-neutral so game, asset, and Studio workspaces agree. */
export const CHAT_INTRO = "You are in a chat inside OhMyGame, working in the current project folder. Keep replies concise.";

/** Shared plan-mode prefix for drivers without a native plan mode (Pi, ACP fallback). */
export const PLAN_ONLY_NOTE = "[Plan mode: read-only inspection. Change nothing, run nothing mutating, and reply with a concise Markdown plan for approval.]\n\n";

/** Shared preview and approval instructions told to every in-chat agent driver (`mcp` vs CLI `omg`). */
export function chatApprovalInstructions(surface: "mcp" | "cli"): string {
  const mcp = surface === "mcp";
  const kind = mcp ? "tool" : "command";
  const yes = mcp ? "`yes: true`" : "`--yes`";
  const lead = mcp ? "Tools with a yes input" : "Commands that support preview";
  return `${lead} (such as publishing, or adding/updating plugins or Skills) only preview without ${yes}. When the person asks you to run one—or a paid ${kind}—call it directly (passing ${yes} for previewed ${kind}s) without asking in prose first; OhMyGame applies the chat's approval rules. If they refuse, don't retry unless asked.`;
}

/** An agent's to-do list as OhMyGame keeps it: each entry's text under `key`, its status as Claude Code, Codex and ACP say it. */
export function todoList(entries: unknown, key: string): ChatTodo[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: Message): ChatTodo[] =>
    typeof entry?.[key] === "string" && entry[key].trim() ? [{ text: entry[key].trim(), status: entry.status === "completed" ? "done" : entry.status === "in_progress" || entry.status === "inProgress" ? "running" : "pending" }] : [],
  );
}
