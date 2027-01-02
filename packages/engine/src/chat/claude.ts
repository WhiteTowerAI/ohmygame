// Drives Claude Code for a chat (H9): one long-lived `claude -p` per chat speaking stream-json on stdin and
// stdout. Its permission requests come to us as `can_use_tool` control requests and become questions in the
// chat. It runs in the project in the chat's permission mode (`auto` by default) with `omg` allowed, while
// publishing still asks in the engine. The person's own Claude Code settings, sign-in and Skills apply.
import { abortError, envValue, killProcessTree, spawnProgram, type Message, readRecords } from "../core/process.ts";
import { type McpForAgent, mcpServersObject, mcpVariables } from "../mcp/module.ts";
import { gatewayAccess, isOwnModel, ownModels, relayModel } from "../gateway/module.ts";
import { getPiBuiltinModelIndex } from "../providers/pi-runtime.ts";
import type { NativeAgentModelEfforts } from "../relay-catalog/project.ts";
import type { ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSkill, sameSkillFolder, stageSkills } from "../skills/library.ts";
import { DEFAULT_CHAT_PERMISSION, type ChatCommand, type ChatHelperMeta, type ChatHelperStep, type ChatModel, type ChatPermissionMode, type ChatStep, type ChatUsage } from "@omg/protocol";
import { type AgentDriver, type AgentLimit, AgentProcess, CHAT_INTRO, COMPACTION_STEP, COMPACTION_TITLE, agentQuestions, chatApprovalInstructions, diagnosticTail, mcpStep, shellStep, type DriverSink, findProgram, homeDir, type StartOptions, type UserMessage, attachedNote, effortsOf, imageType, type AgentInstall, couldNotRun, isFound, programOutput, programVersion, runOnce, todoList, versionedSubdirs, withInstructions } from "./driver.ts";
import { commandPermissionKey, isOhMyGameMcpTool, mcpPermissionKey, parseMcpTool, pathPermissionKey } from "./permissions.ts";
import { isWithinPath, relativePath } from "../core/relative.ts";

/** Told to Claude Code on top of its own prompt. Agents read English. */
const INSTRUCTIONS = `${CHAT_INTRO} Use the \`omg\` CLI for OhMyGame (media generation, playtesting with \`omg play\`; see \`omg help\`). ${chatApprovalInstructions("cli")} Run each \`omg\` command on its own (no \`cd\`, \`&&\`, \`;\`, pipes, or loops) so OhMyGame can approve it directly; prefer your file-editing tools over shell scripts.`;
/** How long `omg` waits before it hands back a job id: under the two minutes Claude Code gives a command,
 * so a generation answers in one command rather than a round of `omg job wait`. */
const COMMAND_WAIT_S = 110;
const MODELS_TIMEOUT_MS = 20_000;

export interface ClaudeOptions {
  /** The program and its first arguments; by default `claude` found as `claudePath()` does. */
  command?: string[];
}

/** Where Claude Code is: `OMG_CLAUDE`, the PATH, common installers, or Claude Desktop's bundled versions. */
export function claudePath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return findProgram(
    "claude",
    envValue(env, "OMG_CLAUDE", platform),
    () => {
      const home = homeDir(env, platform);
      const appData = platform === "win32" ? envValue(env, "APPDATA", platform) : undefined;
      const desktopRoot =
        platform === "darwin"
          ? path.join(home, "Library/Application Support/Claude/claude-code")
          : appData
            ? path.join(appData, "Claude/claude-code")
            : "";
      return [path.join(home, ".claude/local"), ...(desktopRoot ? versionedSubdirs(desktopRoot) : [])];
    },
    env,
    platform,
  );
}

/** One line a person reads for a tool call, e.g. "Ran omg play" or "Edited game.js". */
export function describeTool(name: string, input: Message, cwd: string): string {
  const file = (value: unknown) => (typeof value === "string" ? (path.isAbsolute(value) ? relativePath(cwd, value) || "." : value) : "a file");
  const line = (value: unknown, length = 80) => {
    const text = String(value ?? "").split("\n")[0]!.trim();
    return text.length > length ? `${text.slice(0, length - 1)}…` : text;
  };
  switch (name) {
    case "Bash":
      // A command over several lines (`\` continuations, a script in quotes) reads as one.
      return `Ran ${line(String(input.command ?? "").replace(/\\\n/g, " ").replace(/\s+/g, " "))}`;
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
    case "Agent": {
      const target = [input.description, input.prompt, input.subagent_type].find((v): v is string => typeof v === "string" && v.trim().length > 0);
      const isBackground = input.run_in_background === true;
      return target
        ? `${isBackground ? "Started a helper" : "Asked a helper"}: ${line(target, 60)}`
        : isBackground
          ? "Started a helper"
          : "Asked a helper";
    }
    default: {
      const mcp = mcpName(name);
      return mcp ? (mcp.server === "ohmygame" ? `Used OhMyGame: ${mcp.name}` : `Used ${mcp.server} ${mcp.name}`) : `Used ${name}`;
    }
  }
}

/** An MCP tool's server and name, from Claude Code's `mcp__<server>__<tool>`. */
function mcpName(name: string): { server: string; name: string } | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1]!, name: match[2]! } : undefined;
}

/** What the call does, for a page to word (`ChatStep`). */
export function toolStep(name: string, input: Message, cwd: string): ChatStep {
  const file = (value: unknown) => (typeof value === "string" ? (path.isAbsolute(value) ? relativePath(cwd, value) || "." : value) : undefined);
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.replace(/\\\n/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) : undefined);
  const step = (action: ChatStep["action"], target?: string): ChatStep => (target ? { action, target } : { action });
  switch (name) {
    case "Bash":
      return shellStep(typeof input.command === "string" ? input.command : "");
    case "Write":
      return step("write", file(input.file_path));
    case "Edit":
    case "MultiEdit":
      return step("edit", file(input.file_path));
    case "Read":
      return step("read", file(input.file_path));
    case "Glob":
    case "Grep":
      return step("search", text(input.pattern));
    case "LS":
      return step("list", file(input.path));
    case "WebFetch":
      return step("web_fetch", text(input.url));
    case "WebSearch":
      return step("web_search", text(input.query));
    case "TodoWrite":
      return step("todo");
    case "Task":
    case "Agent": {
      const target = text(input.description) ?? text(input.prompt) ?? text(input.subagent_type);
      const role = text(input.subagent_type)?.slice(0, 80);
      const isBackground = input.run_in_background === true;
      const helper: ChatHelperMeta = { mode: isBackground ? "launch" : "tracked", ...(role ? { role } : {}) };
      return { action: "helper", ...(isBackground ? { name: "start" } : {}), ...(target ? { target } : {}), helper };
    }
    default: {
      const mcp = mcpName(name);
      return mcp ? mcpStep(mcp.server, mcp.name, input) : { action: "other", name };
    }
  }
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Claude Code's `total_cost_usd` is what the session has cost so far, not the turn: it adds up over the process's
 * turns, and a resumed (or forked) session can start from where its last process left off. The last total seen for
 * each session, while the engine runs, so a turn's cost is what it added.
 */
const costTotals = new Map<string, number>();

/**
 * A result message's usage, when it has any. `before` is the session's total before the turn: undefined when it
 * isn't known (a session resumed after the engine started again), and then the turn's cost isn't said. A total below
 * it means Claude Code started the session's count again.
 */
function claudeUsage(message: Message, before: number | undefined, context?: ChatUsage["context"]): ChatUsage | undefined {
  const usage: Message = message.usage ?? {};
  const spent = { input: count(usage.input_tokens), output: count(usage.output_tokens), cacheRead: count(usage.cache_read_input_tokens), cacheWrite: count(usage.cache_creation_input_tokens) };
  if (!spent.input && !spent.output && !spent.cacheRead && !spent.cacheWrite) return undefined;
  const total = count(message.total_cost_usd);
  const cost = before === undefined ? 0 : Math.round((total >= before ? total - before : total) * 1e9) / 1e9;
  return { ...spent, ...(cost > 0 ? { costUsd: cost } : {}), ...(context ? { context } : {}) };
}

/** What a tool returned, as text, for the item's detail. */
function resultText(content: unknown): string {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part: Message) => (part?.type === "text" ? part.text : "")).join("\n") : "";
  return text.trim();
}

/** Maps OhMyGame's unified permission mode to Claude Code's native `--permission-mode` / `set_permission_mode`. */
function claudePermissionMode(mode: ChatPermissionMode): string {
  switch (mode) {
    case "ask":
      return "manual";
    case "accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "bypass":
      return "bypassPermissions";
  }
}

/** The arguments every `claude -p` we run takes: stream-json both ways, permission requests to us. */
const STREAM_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio"];

/**
 * A chat reports its own client name. Keep the tool list Claude Code normally gives its headless sessions. Not
 * CLAUDECODE, which an engine started from a Claude Code session inherits: Claude Code refuses to start inside one.
 */
function claudeClientEnvironment(identifyAsOhMyGame = false): NodeJS.ProcessEnv {
  return {
    CLAUDECODE: undefined,
    CLAUDE_CODE_ENTRYPOINT: identifyAsOhMyGame ? "ohmygame" : undefined,
    CLAUDE_CODE_DISABLE_ARTIFACT: identifyAsOhMyGame ? "1" : undefined,
  };
}

/**
 * The person's MCP servers for this process (`--mcp-config`, added to Claude Code's own): their values are
 * `${VARIABLE}`s it expands from the environment. Their tools ask through the permission prompt like any other.
 */
function mcpConfig(servers: McpForAgent[]): string[] {
  return servers.length ? ["--mcp-config", JSON.stringify({ mcpServers: mcpServersObject(servers) })] : [];
}

/** The plugin OhMyGame's Skills reach Claude Code in: they are `ohmygame:<name>` there. */
const SKILLS_PLUGIN = "ohmygame";

/**
 * Hands the chat's Skills to Claude Code, which reads only a project's .claude/skills by itself: copied into a plugin
 * of the chat's own (`--plugin-dir`), whose folder is a working directory too, so reading a Skill's files is no
 * request to reach outside the project. A Skill the project's .claude/skills has of the same name stays out.
 */
function skillsPlugin(start: Pick<StartOptions, "cwd" | "skills" | "env">): string[] {
  const skills = start.skills;
  if (!skills?.folders.length) return [];
  const effectiveEnv = { ...process.env, ...start.env };
  const own = path.join(start.cwd, ".claude", "skills");
  const claudeHome = effectiveEnv.CLAUDE_CONFIG_DIR || path.join(homeDir(effectiveEnv), ".claude");
  const userSkills = path.join(claudeHome, "skills");
  const staged = stageSkills(
    skills.folders.filter((folder) => {
      const name = path.basename(folder);
      if (readSkill(path.join(own, name)) !== undefined) return false;
      // Skip staging an exact duplicate of an up-to-date user-level Skill (e.g. `omg setup claude`).
      if (sameSkillFolder(folder, path.join(userSkills, name))) return false;
      return true;
    }),
    path.join(skills.staging, "skills"),
  );
  if (!staged.length) return [];
  mkdirSync(path.join(skills.staging, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(skills.staging, ".claude-plugin", "plugin.json"), JSON.stringify({ name: SKILLS_PLUGIN, version: "1.0.0", description: "OhMyGame's Skills for this project" }));
  return ["--plugin-dir", skills.staging, "--add-dir", skills.staging];
}

/**
 * Built-in commands that work in `claude -p` and mean something in a chat (each tried with Claude Code 2.1.337): the
 * rest are for its terminal (`/color`, `/config`), ours to do elsewhere (`/model`, `/clear`, `/rename`, `/mcp`), need
 * a Git remote (`/security-review`) or read every project's sessions (`/insights`).
 */
const CLAUDE_BUILT_INS = new Set(["compact", "context", "usage", "init", "code-review", "simplify", "verify", "goal"]);

/** Claude Code's models, from its answer to `initialize` (falling back to `list_models` when empty): no model request is made. */
async function listModels(
  program: string,
  first: string[],
  start: Omit<StartOptions, "resume" | "model"> & { signal?: AbortSignal },
): Promise<{ models: ChatModel[]; nativeEfforts: Map<string, NativeAgentModelEfforts> }> {
  const init = await initialize(program, first, start, "models");
  const listed: Message[] = init.models ?? [];
  const disabledReason = typeof init.fast_mode_disabled_reason === "string" ? init.fast_mode_disabled_reason : undefined;
  // Headless Claude Code reports `sdk_opt_in_required` until the client opts in via flag settings; other reasons (e.g. org policy) mean fast mode is unavailable.
  const fastAllowed = !disabledReason || disabledReason === "sdk_opt_in_required";
  const fastOn = init.fast_mode_state === "on";
  const nativeEfforts = new Map<string, NativeAgentModelEfforts>();
  const models: ChatModel[] = [];
  for (const model of listed) {
    if (typeof model.value !== "string" || typeof model.displayName !== "string") continue;
    const hasFast = fastAllowed && model.supportsFastMode === true;
    const levels = model.supportsEffort === false ? [] : model.supportedEffortLevels;
    const effortInfo = effortsOf(levels);
    if (Array.isArray(levels)) {
      const nativeEntry: NativeAgentModelEfforts = effortInfo.efforts
        ? { supportsEffort: true, efforts: effortInfo.efforts }
        : { supportsEffort: false };
      const resolved = typeof model.resolvedModel === "string" && model.resolvedModel.trim() ? model.resolvedModel.trim().toLowerCase() : undefined;
      if (resolved) nativeEfforts.set(resolved, nativeEntry);
      const val = model.value.trim().toLowerCase();
      if (val && val !== "default") nativeEfforts.set(val, nativeEntry);
    }
    models.push({
      id: model.value,
      title: model.displayName,
      ...(typeof model.description === "string" ? { description: model.description } : {}),
      ...(model.value === "default" ? { default: true } : {}),
      ...effortInfo,
      ...(hasFast ? { speeds: [{ id: "fast", label: "Fast" }], ...(fastOn ? { defaultSpeed: "fast" } : {}) } : {}),
    });
  }
  return { models, nativeEfforts };
}

/** Its Skills and the person's commands, and the built-ins that work here, from its answer to `initialize`. */
function parseClaudeCommands(listed: Message[] | undefined): ChatCommand[] {
  return (listed ?? [])
    .filter((command) => typeof command.name === "string" && command.name && (!command.builtin || CLAUDE_BUILT_INS.has(command.name)))
    .map((command) => {
      const description = typeof command.menuDescription === "string" && command.menuDescription ? command.menuDescription : command.description;
      return { name: command.name, ...(typeof description === "string" && description ? { description } : {}), ...(typeof command.argumentHint === "string" && command.argumentHint ? { argument: command.argumentHint } : {}) };
    });
}

async function listCommands(program: string, first: string[], start: Omit<StartOptions, "resume" | "model"> & { signal?: AbortSignal }): Promise<ChatCommand[]> {
  return parseClaudeCommands((await initialize(program, first, start, "commands")).commands);
}

/**
 * Claude Code's answer to `initialize` on a short-lived process: no model request is made. When `need === "models"`
 * and `initialize` returns an empty model list, falls back to `list_models` (#1087). With `need === "usage"`, also
 * requests `get_usage` (the account's plan windows).
 */
function initialize(program: string, first: string[], start: Omit<StartOptions, "resume" | "model"> & { signal?: AbortSignal }, need: "models" | "commands" | "usage"): Promise<Message> {
  if (start.signal?.aborted) return Promise.reject(abortError(start.signal));
  return new Promise((resolve, reject) => {
    const child = spawnProgram(program, [...first, ...STREAM_ARGS, ...skillsPlugin(start)], {
      cwd: start.cwd,
      env: { ...process.env, ...start.env, ...claudeClientEnvironment() },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stderr = "";
    let done = false;
    let exitDrain: NodeJS.Timeout | undefined;
    const onAbort = () => finish(abortError(start.signal!));
    const finish = (error?: Error, answer?: Message) => {
      if (done) return;
      done = true;
      start.signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      clearTimeout(exitDrain);
      child.stdin?.end();
      void killProcessTree(child, { graceMs: 1_500 }).finally(() => (error ? reject(error) : resolve(answer!)));
    };
    start.signal?.addEventListener("abort", onAbort, { once: true });
    let listed: Message | undefined;
    const timer = setTimeout(() => {
      const said = diagnosticTail(stderr, 2);
      const base = listed && need === "usage" ? "Claude Code didn't read usage limits in time" : "Claude Code didn't list its models in time";
      finish(new Error(`${base}${said ? `: ${said}` : "."}`));
    }, MODELS_TIMEOUT_MS);
    timer.unref();
    child.once("error", (cause) => finish(new Error(couldNotRun("Claude Code", program, cause, CLAUDE_INSTALL, "OMG_CLAUDE"))));
    child.stdin!.on("error", () => {});
    child.stderr!.on("error", () => {});
    child.stderr!.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2_000)));
    const onClosed = (code: number | null) => {
      const said = diagnosticTail(stderr, 2);
      finish(new Error(`Claude Code quit (${code}) before listing its models${said ? `: ${said}` : "."}`));
    };
    child.once("close", onClosed);
    child.once("exit", (code) => {
      if (done) return;
      exitDrain = setTimeout(() => onClosed(code), 250);
      exitDrain.unref();
    });
    readRecords(
      child.stdout!,
      (message) => {
        if (message.type !== "control_response") return;
        const requestId = message.response?.request_id;
        if (requestId === "usage" && listed) {
          if (message.response.subtype !== "success") {
            return finish(new Error(String(message.response.error ?? "Claude Code couldn't read usage limits.")));
          }
          return finish(undefined, { ...listed, usage: message.response.response ?? {} });
        }
        if (requestId === "list_models" && listed) {
          if (message.response.subtype !== "success") {
            const reason = String(message.response.error ?? "");
            if (/unknown|unsupported|unrecognized|not found/i.test(reason)) return finish(undefined, listed);
            return finish(new Error(reason || "Claude Code couldn't list its models."));
          }
          const answer: Message = message.response.response ?? {};
          return finish(undefined, { ...listed, models: Array.isArray(answer.models) ? answer.models : listed.models });
        }
        if (requestId !== "models") return;
        if (message.response.subtype !== "success") return finish(new Error(String(message.response.error ?? "Claude Code couldn't list its models.")));
        const answer: Message = message.response.response ?? {};
        listed = {
          models: Array.isArray(answer.models) ? answer.models : [],
          commands: Array.isArray(answer.commands) ? answer.commands : [],
          ...(typeof answer.fast_mode_state === "string" ? { fast_mode_state: answer.fast_mode_state } : {}),
          ...(typeof answer.fast_mode_disabled_reason === "string" ? { fast_mode_disabled_reason: answer.fast_mode_disabled_reason } : {}),
        };
        if (need === "models" && !listed.models.length) {
          child.stdin!.write(`${JSON.stringify({ type: "control_request", request_id: "list_models", request: { subtype: "list_models" } })}\n`);
          return;
        }
        if (need === "usage") {
          child.stdin!.write(`${JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage" } })}\n`);
          return;
        }
        return finish(undefined, listed);
      },
      { onError: (cause) => finish(cause instanceof Error ? cause : new Error(String(cause))) },
    );
    child.stdin!.write(`${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`);
  });
}

/**
 * Claude Code's environment for an `ohmygame/` model: the engine's gateway as its Anthropic address, the engine's
 * token as its bearer, and no key of the person's (it would win). Every model tier it picks by itself is the same one:
 * the relay may have no other. Any other model: the environment as it is, on the person's own sign-in.
 */
export function withGateway(env: NodeJS.ProcessEnv, model: string | undefined): NodeJS.ProcessEnv {
  if (!isOwnModel(model)) return env;
  const access = gatewayAccess(env.OMG_HOME ?? "");
  if (!access) throw new Error("OhMyGame's models need the engine running: run `omg`, then try again.");
  const { ANTHROPIC_API_KEY: _key, ...rest } = env;
  const id = relayModel(model!);
  // Every tier it may pick for itself (subagents, background work) is this one: the relay may have no other.
  return { ...rest, ANTHROPIC_BASE_URL: access.url, ANTHROPIC_AUTH_TOKEN: access.token, ANTHROPIC_DEFAULT_OPUS_MODEL: id, ANTHROPIC_DEFAULT_SONNET_MODEL: id, ANTHROPIC_DEFAULT_HAIKU_MODEL: id, ANTHROPIC_SMALL_FAST_MODEL: id };
}

const truthyFlag = (value: string | undefined) => /^(?:1|true)$/i.test(value?.trim() ?? "");

function readClaudeSettings(file: string): { env?: Record<string, string>; apiKeyHelper?: string } {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { env?: unknown; apiKeyHelper?: unknown };
    const env: Record<string, string> = {};
    if (parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)) {
      for (const [key, value] of Object.entries(parsed.env as Record<string, unknown>)) {
        if (typeof value === "string") env[key] = value;
      }
    }
    const apiKeyHelper = typeof parsed.apiKeyHelper === "string" && parsed.apiKeyHelper.trim() ? parsed.apiKeyHelper.trim() : undefined;
    return { env, ...(apiKeyHelper ? { apiKeyHelper } : {}) };
  } catch {
    return {};
  }
}

/**
 * Checks whether Claude Code is configured to authenticate without `claude auth login`:
 * `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `apiKeyHelper`, or Bedrock/Vertex/Foundry flags
 * in `process.env` or `<configDir>/settings(.local).json`.
 */
export function claudeCustomAuth(
  configDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { signedIn: true; detail: string } | undefined {
  const base = configDir ? readClaudeSettings(path.join(configDir, "settings.json")) : {};
  const local = configDir ? readClaudeSettings(path.join(configDir, "settings.local.json")) : {};
  const merged: Record<string, string | undefined> = { ...base.env, ...local.env };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value;
  }
  if (truthyFlag(merged.CLAUDE_CODE_USE_BEDROCK)) return { signedIn: true, detail: "Bedrock" };
  if (truthyFlag(merged.CLAUDE_CODE_USE_VERTEX)) return { signedIn: true, detail: "Vertex" };
  if (truthyFlag(merged.CLAUDE_CODE_USE_FOUNDRY)) return { signedIn: true, detail: "Foundry" };
  if (merged.ANTHROPIC_API_KEY?.trim() || merged.ANTHROPIC_AUTH_TOKEN?.trim()) return { signedIn: true, detail: "API key" };
  if (local.apiKeyHelper || base.apiKeyHelper) return { signedIn: true, detail: "API key helper" };
  return undefined;
}

/** From code.claude.com/docs/en/setup: the native installer. */
export const CLAUDE_INSTALL: AgentInstall = {
  command: process.platform === "win32" ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash",
  url: "https://code.claude.com/docs/en/setup",
  signIn: "claude auth login",
  update: "claude update",
};

/** A turn Claude Code ended because it isn't signed in, said as what to do here. */
export const CLAUDE_SIGNED_OUT = "Claude Code isn't signed in. Run `claude auth login` in a terminal and send again, or choose another agent or one of OhMyGame's models.";

export function claudeDriver(options: ClaudeOptions = {}): AgentDriver {
  return {
    title: "Claude Code",
    instructions: INSTRUCTIONS,
    forks: "through",
    plans: true,
    install: CLAUDE_INSTALL,
    installed: () => Boolean(options.command) || isFound(claudePath()),
    program: () => options.command?.[0] ?? claudePath(),
    version() {
      const [program, ...first] = options.command ?? [claudePath()];
      return programVersion(program!, [...first, "--version"], { ...process.env, ...claudeClientEnvironment() });
    },
    async auth() {
      const [program, ...first] = options.command ?? [claudePath()];
      const said = await programOutput(program!, [...first, "auth", "status"], { ...process.env, ...claudeClientEnvironment() });
      try {
        const status = JSON.parse(said?.text.slice(said.text.indexOf("{"), said.text.lastIndexOf("}") + 1) ?? "") as {
          loggedIn?: unknown;
          email?: unknown;
          orgName?: unknown;
          subscriptionType?: unknown;
          authMethod?: unknown;
        };
        if (typeof status.loggedIn !== "boolean") return undefined;
        if (!status.loggedIn) {
          const configDir = process.env.CLAUDE_CONFIG_DIR ?? (options.command ? undefined : path.join(os.homedir(), ".claude"));
          const env = options.command && !process.env.CLAUDE_CONFIG_DIR ? {} : process.env;
          return claudeCustomAuth(configDir, env) ?? { signedIn: false };
        }
        const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
        const account = str(status.email) ?? str(status.orgName);
        const sub = str(status.subscriptionType);
        const rawMethod = str(status.authMethod);
        const method =
          rawMethod === "oauth_token"
            ? "OAuth"
            : rawMethod === "api_key" || rawMethod === "apiKey"
              ? "API key"
              : rawMethod && rawMethod !== "none"
                ? rawMethod
                : undefined;
        const detail = sub ? sub[0]!.toUpperCase() + sub.slice(1) : method;
        return { signedIn: true, ...(account ? { account } : {}), ...(detail ? { detail } : {}) };
      } catch {
        return undefined;
      }
    },
    async models(start) {
      const [program, ...first] = options.command ?? [claudePath()];
      // OhMyGame's Claude models after its own: paid from the OhMyGame account, through the engine's gateway.
      const [{ models, nativeEfforts }, builtinIndex] = await Promise.all([
        listModels(program!, first, start),
        getPiBuiltinModelIndex().catch(() => undefined),
      ]);
      return [...models, ...ownModels(start.env.OMG_HOME, "claude", { nativeEfforts, builtinIndex })];
    },
    commands(start) {
      const [program, ...first] = options.command ?? [claudePath()];
      return listCommands(program!, first, start);
    },
    async limits(start) {
      const [program, ...first] = options.command ?? [claudePath()];
      return claudeUsageLimits((await initialize(program!, first, start, "usage")).usage?.rate_limits);
    },
    answer(answer) {
      const [program, ...first] = options.command ?? [claudePath()];
      // The small model: a short answer needn't wait for or spend the person's chat model.
      const args = [...first, "-p", answer.prompt, "--output-format", "json", "--model", "haiku", "--tools", "", "--strict-mcp-config", "--no-session-persistence"];
      return runOnce(program!, () => args, { ...answer, env: { ...answer.env, ...claudeClientEnvironment() }, title: "Claude Code" }, (stdout) => {
        const result = JSON.parse(stdout) as Message;
        if (result.is_error || typeof result.result !== "string") throw new Error(`Claude Code couldn't answer: ${String(result.result ?? result.subtype ?? "no result")}`);
        return result.result;
      });
    },
    start(start, sink) {
      const [program, ...first] = options.command ?? [claudePath()];
      const mcp = mcpVariables(start.mcp ?? []);
      const permission = start.permission ?? DEFAULT_CHAT_PERMISSION;
      const args = [
        ...first,
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool", "stdio",
        // Omit `--permission-mode` for `ask` so both newer (`manual`) and older (`default`) Claude CLIs start in ask mode.
        ...(permission === "ask" ? [] : ["--permission-mode", claudePermissionMode(permission)]),
        "--allowedTools", "Bash(omg:*)", "Bash(ohmygame:*)",
        "--append-system-prompt", withInstructions(INSTRUCTIONS, start),
        // Going back: a new session from the old one, through the message `--resume-session-at` names.
        ...(start.fork ? ["--resume", start.fork.session, "--fork-session", ...(start.fork.through ? ["--resume-session-at", start.fork.through] : [])] : start.resume ? ["--resume", start.resume] : []),
        ...(start.model ? ["--model", relayModel(start.model)] : []),
        ...skillsPlugin(start),
        ...mcpConfig(mcp.servers),
      ];
      const env = { ...process.env, ...start.env, ...mcp.env, ...claudeClientEnvironment(start.identifyAsOhMyGame), OMG_WAIT: String(COMMAND_WAIT_S) };
      const child = spawnProgram(program!, args, { cwd: start.cwd, env: withGateway(env, start.model), stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
      return new ClaudeSession(child, program!, start, sink);
    },
  };
}

/** Claude Code's tool that proposes a plan and leaves plan mode: the chat shows the plan, the person carries it out. */
const PLAN_TOOL = "ExitPlanMode";
const PLAN_SHOWN = "The plan is visible in chat. Stop here and wait for the person's response.";

/** Claude Code's tool for questions with choices, answered from the chat's card. */
const QUESTION_TOOL = "AskUserQuestion";

class ClaudeSession {
  readonly #process: AgentProcess;
  readonly #sink: DriverSink;
  readonly #start: StartOptions;
  readonly #cwd: string;
  /** Titles of tool calls by id, to report them done. */
  readonly #tools = new Map<string, { title: string; step: ChatStep }>();
  /** Active helper (`Task`/`Agent`) progress state keyed by parent `tool_use_id`. */
  readonly #helpers = new Map<string, { title: string; step: ChatStep; steps: number; recent: ChatHelperStep[]; activeTools: Map<string, ChatHelperStep>; isBackground: boolean; taskTracked: boolean }>();
  /** Maps Claude Code background `task_id` to its originating parent `tool_use_id`. */
  readonly #taskToHelper = new Map<string, string>();
  /** Messages whose text was streamed. Their complete copy counts blocks differently (no thinking), so it is skipped whole. */
  readonly #streamed = new Set<string>();
  /** Pending `"manual"` permission-mode probes, so `"manual"` can fall back to `"default"` before sending a turn. */
  readonly #modeRequests = new Map<string, { mode: string; done: () => void }>();
  /** Request id of the startup `initialize` control request and its cached slash commands. */
  #initId: string | undefined;
  #commands: ChatCommand[] | undefined;
  #commandsWaiters: ((commands: ChatCommand[] | undefined) => void)[] = [];
  #commandsSettled = false;
  /** Resolved ask mode for this process; flips to `"default"` once `"manual"` is rejected by an older Claude CLI. */
  #askMode: "manual" | "default" = "manual";
  #modeReady: Promise<void> | undefined;
  #gone = false;
  #message = "";
  #model: string | undefined;
  #permission: ChatPermissionMode;
  /** The permission mode Claude Code is currently in; a turn in plan mode switches it temporarily to `"plan"`. */
  #mode: string;
  /** The effort level set on it; undefined: its own (it starts with no `--effort`, so clearing the overlay goes back there). */
  #effort: string | undefined;
  /** The speed tier set on it (`"fast"`, `"standard"`, or undefined for its own). */
  #speed: string | undefined;
  #busy = false;
  /** The session's cost so far (`costTotals`); undefined while it isn't known. */
  #costBefore: number | undefined;
  /** Last assistant message UUID seen in the current turn, for per-checkpoint cost baselines on fork. */
  #lastMark: string | undefined;
  #stopping = false;
  /** Messages sent, for the to-do list's item: one a turn. */
  #sends = 0;
  /** The last request's prompt and reply, in tokens, and its model: how full the context is. */
  #request: { prompt: number; output: number; model?: string } = { prompt: 0, output: 0 };
  /** Accumulated assistant text and verified written markdown plan path for `ExitPlanMode` calls that omit `input.plan`. */
  #lastText = "";
  #planFile: string | undefined;
  readonly #pendingPlanWrites = new Map<string, string>();
  /** Tasks created/updated via Claude Code's newer `TaskCreate`/`TaskUpdate` tools, committed once `tool_result` succeeds. */
  readonly #tasks = new Map<string, { content: string; status: "pending" | "in_progress" | "completed" }>();
  readonly #pendingTasks = new Map<string, { kind: "create" | "update"; input: Message }>();
  #taskSeq = 0;
  /** This turn's API error was that it isn't signed in. */
  #signedOut = false;
  #retries = 0;
  #compactions = 0;
  #compactingId: string | undefined;
  #lastErrorStatus: number | undefined;
  #lastErrorCode: string | undefined;
  #lastErrorModel: string | undefined;
  #requests = 0;

  constructor(child: ChildProcess, program: string, start: StartOptions, sink: DriverSink) {
    this.#sink = sink;
    this.#start = start;
    this.#cwd = start.cwd;
    this.#model = start.model;
    this.#permission = start.permission ?? DEFAULT_CHAT_PERMISSION;
    this.#mode = this.#permission === "ask" ? "" : claudePermissionMode(this.#permission);
    // Reuse a known cumulative session cost on plain resume or fork (keyed by checkpoint UUID when `through` is set);
    // unknown checkpoints or post-restart resumes keep baseline unknown rather than subtracting a wrong session total.
    const key = start.fork?.through
      ? `${start.fork.session}\0${start.fork.through}`
      : start.fork?.before
        ? undefined
        : (start.fork?.session ?? start.resume);
    this.#costBefore = !start.fork && !start.resume ? 0 : key ? costTotals.get(key) : undefined;
    this.#process = new AgentProcess(child, {
      title: "Claude Code",
      notRun: (cause) => couldNotRun("Claude Code", program, cause, CLAUDE_INSTALL, "OMG_CLAUDE"),
      record: (message) => this.#handle(message),
      exited: (why) => {
        this.#gone = true;
        for (const pending of this.#modeRequests.values()) pending.done();
        this.#modeRequests.clear();
        this.#resolveCommands(undefined);
        sink.exited(why);
      },
    });
    this.#initId = this.#id();
    this.#process.write({ type: "control_request", request_id: this.#initId, request: { subtype: "initialize" } });
    // Explicitly enforce Ask mode immediately after initialize so a user's global Claude defaultMode (e.g. auto/bypass) can't leak in.
    if (this.#permission === "ask") this.#setMode(this.#claudeMode("ask"));
  }

  #resolveCommands(commands: ChatCommand[] | undefined): void {
    if (this.#commandsSettled) return;
    this.#commandsSettled = true;
    this.#commands = commands;
    const waiters = this.#commandsWaiters.splice(0);
    for (const resolve of waiters) resolve(commands?.slice());
  }

  commands(): Promise<ChatCommand[] | undefined> {
    if (this.#commandsSettled || this.#gone) return Promise.resolve(this.#commands?.slice());
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = this.#commandsWaiters.indexOf(onReady);
        if (index >= 0) this.#commandsWaiters.splice(index, 1);
        resolve(this.#commands?.slice());
      }, 2_000);
      timer.unref();
      const onReady = (commands: ChatCommand[] | undefined) => {
        clearTimeout(timer);
        resolve(commands);
      };
      this.#commandsWaiters.push(onReady);
    });
  }

  #claudeMode(mode: ChatPermissionMode): string {
    return mode === "ask" ? this.#askMode : claudePermissionMode(mode);
  }

  send(message: UserMessage): void {
    this.#busy = true;
    this.#stopping = false;
    this.#sends++;
    this.#request = { prompt: 0, output: 0 };
    this.#lastText = "";
    this.#planFile = undefined;
    this.#retries = 0;
    this.#lastErrorStatus = undefined;
    this.#lastErrorCode = undefined;
    this.#lastErrorModel = undefined;
    this.#lastMark = undefined;
    this.#pendingPlanWrites.clear();
    this.#pendingTasks.clear();
    this.#helpers.clear();
    this.#taskToHelper.clear();
    // Claude Code takes requests in order, so the turn runs on the new model.
    if (message.model && message.model !== this.#model) {
      this.#model = message.model;
      this.#process.write({ type: "control_request", request_id: this.#id(), request: { subtype: "set_model", model: relayModel(message.model) } });
    }
    if (message.permission) this.#permission = message.permission;
    // Plan mode is Claude Code's own permission mode, for this turn; the next one restores the chat's permission mode.
    this.#setMode(message.plan ? "plan" : this.#claudeMode(this.#permission));
    // Effort and fast mode are flag settings of this process only; null clears each overlay back to Claude Code's own setting.
    const flagSettings: Record<string, unknown> = {};
    if (message.effort !== this.#effort) {
      this.#effort = message.effort;
      flagSettings.effortLevel = message.effort ?? null;
    }
    if (message.speed !== this.#speed) {
      this.#speed = message.speed;
      flagSettings.fastMode = !isOwnModel(message.model ?? this.#start.model) ? (message.speed === "fast" ? true : message.speed === "standard" ? false : null) : null;
    }
    if (Object.keys(flagSettings).length) {
      this.#process.write({ type: "control_request", request_id: this.#id(), request: { subtype: "apply_flag_settings", settings: flagSettings } });
    }
    const text = message.text + attachedNote(message, this.#cwd);
    const pictures = message.images.map((file) => {
      const bytes = readFileSync(file);
      return { type: "image", source: { type: "base64", media_type: imageType(file, bytes), data: bytes.toString("base64") } };
    });
    const userRecord: Message = { type: "user", message: { role: "user", content: pictures.length ? [{ type: "text", text }, ...pictures] : text } };
    if (this.#mode === "manual" && this.#modeReady) {
      const wait = this.#modeReady;
      void wait
        .then(() => {
          if (this.#gone) return;
          if (this.#stopping) {
            this.#busy = false;
            this.#stopping = false;
            this.#sink.ended({ stopped: true });
            return;
          }
          this.#process.write(userRecord);
        })
        .catch(() => {});
      return;
    }
    this.#process.write(userRecord);
  }

  setPermission(mode: ChatPermissionMode): void {
    this.#permission = mode;
    if (this.#mode !== "plan") this.#setMode(this.#claudeMode(mode));
  }

  #setMode(mode: string): void {
    if (mode === this.#mode) return;
    this.#mode = mode;
    const id = this.#id();
    if (mode === "manual") {
      let resolve!: () => void;
      const ready = new Promise<void>((r) => (resolve = r));
      const finish = () => {
        clearTimeout(timer);
        if (this.#modeReady === ready) this.#modeReady = undefined;
        resolve();
      };
      const timer = setTimeout(() => {
        this.#modeRequests.delete(id);
        finish();
      }, 5_000);
      timer.unref();
      this.#modeReady = ready;
      this.#modeRequests.set(id, { mode, done: finish });
    }
    this.#process.write({ type: "control_request", request_id: id, request: { subtype: "set_permission_mode", mode } });
  }

  stop(): void {
    if (!this.#busy || this.#stopping) return;
    this.#stopping = true;
    this.#process.write({ type: "control_request", request_id: this.#id(), request: { subtype: "interrupt" } });
  }

  close(): Promise<void> {
    return this.#process.close();
  }

  #id(): string {
    return `omg-${++this.#requests}`;
  }

  #finishCompaction(status: "done" | "failed", create = false): void {
    const id = this.#compactingId ?? (create ? `compact-${++this.#compactions}` : undefined);
    if (!id) return;
    this.#compactingId = undefined;
    this.#sink.tool(id, COMPACTION_TITLE, status, undefined, COMPACTION_STEP);
  }

  #handle(message: Message): void {
    const parentId = typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id.length > 0 ? message.parent_tool_use_id : undefined;
    const isSubagent = Boolean(parentId);
    switch (message.type) {
      case "system":
        if (message.subtype === "init" && typeof message.session_id === "string") this.#sink.session(message.session_id);
        if (message.subtype === "api_retry" && !isSubagent) {
          this.#retries++;
          const { attempt, max_retries: max, error_status: status, error } = message;
          if (count(status)) this.#lastErrorStatus = count(status);
          if (typeof error === "string" && error) this.#lastErrorCode = error;
          const delay = count(message.retry_delay_ms);
          const detail = [
            count(attempt) && (count(max) ? `${attempt}/${max}` : attempt),
            count(status) && `HTTP ${status}`,
            typeof error === "string" && error.replaceAll("_", " "),
            delay && `${Math.ceil(delay / 1000)}s`,
          ].filter(Boolean).join(" · ");
          return this.#sink.retrying?.(`retry-${this.#sends}`, detail || "Claude Code");
        }
        if (message.subtype === "status" && message.status === "compacting" && !isSubagent) {
          if (!this.#compactingId) {
            this.#compactingId = `compact-${++this.#compactions}`;
            this.#sink.tool(this.#compactingId, COMPACTION_TITLE, "running", undefined, COMPACTION_STEP);
          }
          return;
        }
        if (message.subtype === "compact_boundary" && !isSubagent) {
          this.#request = { prompt: 0, output: 0 };
          return this.#finishCompaction("done", true);
        }
        if (
          message.subtype === "task_started" ||
          message.subtype === "task_progress" ||
          message.subtype === "task_updated" ||
          message.subtype === "task_notification"
        ) {
          this.#handleTaskEvent(message);
        }
        return;
      case "stream_event": {
        if (isSubagent) return;
        const event = message.event ?? {};
        if (event.type === "message_start") this.#message = event.message?.id ?? "";
        // A request's reply as it ends: its whole length, which the message's own usage doesn't have yet.
        if (event.type === "message_delta" && count(event.usage?.output_tokens)) this.#request.output = count(event.usage.output_tokens);
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
          this.#streamed.add(this.#message);
          this.#lastText += String(event.delta.text ?? "");
          this.#sink.text(`${this.#message}:${event.index}`, event.delta.text);
        }
        return;
      }
      case "assistant": {
        // Subagent transcripts carry `parent_tool_use_id` and must not pollute the parent reply, context window, fork mark, or todos,
        // but we safely relay their inner tool calls as ephemeral helper progress.
        if (parentId) {
          this.#handleSubagentAssistant(parentId, message);
          return;
        }
        // Each request's prompt and reply, on its model: the context the next one starts from.
        const request: Message = message.message?.usage ?? {};
        const prompt = count(request.input_tokens) + count(request.cache_read_input_tokens) + count(request.cache_creation_input_tokens);
        if (prompt) this.#request = { prompt, output: Math.max(count(request.output_tokens), message.message?.id === this.#message ? this.#request.output : 0), ...(typeof message.message?.model === "string" ? { model: message.message.model } : {}) };
        // An API error comes as a made-up reply and again as the turn's result: said once, there.
        if (message.is_api_error_message) {
          if (message.error === "authentication_failed") this.#signedOut = true;
          if (typeof message.error === "string" && message.error) this.#lastErrorCode = message.error;
          if (typeof message.message?.model === "string" && message.message.model) this.#lastErrorModel = message.message.model;
          return;
        }
        // The turn's last reply is where a fork goes through to.
        this.#finishCompaction("done");
        if (typeof message.uuid === "string") {
          this.#lastMark = message.uuid;
          this.#sink.mark?.(message.uuid);
        }
        const content: Message[] = Array.isArray(message.message?.content) ? message.message.content : [];
        content.forEach((block, index) => {
          // Without partial messages, the whole text arrives here only.
          if (block.type === "text" && block.text && !this.#streamed.has(message.message?.id)) {
            this.#lastText += String(block.text);
            this.#sink.text(`${message.message?.id}:${index}`, block.text);
          }
          // Sync Claude Code's self-initiated `EnterPlanMode` so the next non-plan turn restores permission mode.
          if (block.type === "tool_use" && block.name === "EnterPlanMode") {
            this.#mode = "plan";
            return;
          }
          // The plan it proposes in plan mode is an item of its own; `#answer` refuses the switch out of plan mode.
          if (block.type === "tool_use" && block.name === PLAN_TOOL) {
            const inline = typeof block.input?.plan === "string" && block.input.plan.trim() ? block.input.plan : undefined;
            const fromFile = !inline && this.#planFile ? readClaudePlanFile(this.#planFile, this.#cwd) : undefined;
            const text = inline ?? fromFile ?? (this.#lastText.trim() || undefined);
            if (text) this.#sink.plan?.(block.id, text);
            return;
          }
          // Its to-do list is the turn's progress, one item a turn (TodoWrite or newer TaskCreate/TaskUpdate).
          if (block.type === "tool_use" && block.name === "TodoWrite") {
            this.#sink.todos?.(`todos-${this.#sends}`, todoList(block.input?.todos, "content"));
          } else if (block.type === "tool_use" && (block.name === "TaskCreate" || block.name === "TaskUpdate")) {
            this.#pendingTasks.set(block.id, { kind: block.name === "TaskCreate" ? "create" : "update", input: (block.input ?? {}) as Message });
          } else if (block.type === "tool_use" && (block.name === "TaskList" || block.name === "TaskGet")) {
            return;
          } else if (block.type === "tool_use" && block.name !== QUESTION_TOOL) {
            if (this.#mode === "plan" && block.name === "Write" && typeof block.input?.file_path === "string" && /\.md$/i.test(block.input.file_path)) {
              this.#pendingPlanWrites.set(block.id, block.input.file_path);
            }
            const title = describeTool(block.name, block.input ?? {}, this.#cwd);
            const step = toolStep(block.name, block.input ?? {}, this.#cwd);
            this.#tools.set(block.id, { title, step });
            if (step.action === "helper") {
              const isBackground = step.helper?.mode === "launch";
              this.#helpers.set(block.id, { title, step, steps: 0, recent: [], activeTools: new Map(), isBackground, taskTracked: false });
              this.#sink.tool(block.id, title, "running", undefined, step);
              if (!isBackground) this.#sink.helperProgress?.(block.id, { state: "starting", steps: 0, lastActivityAt: new Date().toISOString() });
            } else {
              this.#sink.tool(block.id, title, "running", undefined, step);
            }
          }
        });
        return;
      }
      case "user": {
        if (parentId) {
          this.#handleSubagentUser(parentId, message);
          return;
        }
        const content: Message[] = Array.isArray(message.message?.content) ? message.message.content : [];
        for (const block of content) {
          if (block.type !== "tool_result") continue;
          const pendingPlan = this.#pendingPlanWrites.get(block.tool_use_id);
          if (pendingPlan) {
            this.#pendingPlanWrites.delete(block.tool_use_id);
            if (!block.is_error) this.#planFile = pendingPlan;
          }
          const pendingTask = this.#pendingTasks.get(block.tool_use_id);
          if (pendingTask) {
            this.#pendingTasks.delete(block.tool_use_id);
            if (!block.is_error) this.#commitTask(pendingTask.kind, pendingTask.input, resultText(block.content));
          }
          if (this.#tools.has(block.tool_use_id)) {
            const { title, step } = this.#tools.get(block.tool_use_id)!;
            this.#tools.delete(block.tool_use_id);
            const helper = this.#helpers.get(block.tool_use_id);
            const detail = resultText(block.content) || undefined;
            if (helper) {
              if ((helper.isBackground || helper.taskTracked) && !block.is_error) {
                // Background launch returned a launch receipt: if `task_started` already bound a live lifecycle, keep it
                // running until `task_notification`; otherwise settle honestly as `launch` without claiming completion.
                if (helper.taskTracked) continue;
                const launchStep: ChatStep = { ...step, name: "start", helper: { ...(step.helper ?? { mode: "launch" }), mode: "launch" } };
                helper.step = launchStep;
                this.#sink.helperProgress?.(block.tool_use_id, null);
                this.#sink.tool(block.tool_use_id, title, "done", detail, launchStep);
                continue;
              }
              const finishedStep: ChatStep = {
                ...step,
                helper: {
                  ...(step.helper ?? { mode: "tracked" }),
                  mode: "tracked",
                  outcome: block.is_error ? "failed" : "completed",
                  ...(helper.steps > 0 ? { steps: helper.steps } : {}),
                  finishedAt: new Date().toISOString(),
                },
              };
              this.#helpers.delete(block.tool_use_id);
              this.#sink.helperProgress?.(block.tool_use_id, null);
              this.#sink.tool(block.tool_use_id, title, block.is_error ? "failed" : "done", detail, finishedStep);
              continue;
            }
            this.#sink.tool(block.tool_use_id, title, block.is_error ? "failed" : "done", detail, step);
          }
        }
        return;
      }
      case "rate_limit_event":
        return this.#sink.limits?.(claudeLimits(message.rate_limit_info));
      case "control_request":
        void this.#answer(message).catch(() => {});
        return;
      case "control_response": {
        const response = message.response ?? {};
        const id = typeof response.request_id === "string" ? response.request_id : undefined;
        if (id && id === this.#initId) {
          const answer: Message = response.response ?? {};
          this.#resolveCommands(response.subtype === "success" && Array.isArray(answer.commands) ? parseClaudeCommands(answer.commands) : undefined);
          return;
        }
        const pending = id ? this.#modeRequests.get(id) : undefined;
        if (pending) {
          this.#modeRequests.delete(id!);
          // Older Claude Code versions use `"default"` where newer versions use `"manual"`.
          if (response.subtype === "error" && pending.mode === "manual") {
            this.#askMode = "default";
            if (this.#mode === "manual") {
              this.#mode = "default";
              this.#process.write({ type: "control_request", request_id: this.#id(), request: { subtype: "set_permission_mode", mode: "default" } });
            }
          }
          pending.done();
        }
        return;
      }
      case "result": {
        this.#busy = false;
        const stopped = this.#stopping;
        this.#stopping = false;
        this.#finishCompaction(stopped || message.is_error || message.subtype !== "success" ? "failed" : "done");
        this.#streamed.clear();
        // The result's usage adds up the turn's requests.
        // The window of the model that made the last request; the result lists each model the turn used.
        const window = this.#request.model ? count((message.modelUsage as Record<string, Message> | undefined)?.[this.#request.model]?.contextWindow) : 0;
        const usage = claudeUsage(message, this.#costBefore, this.#request.prompt && window ? { used: this.#request.prompt + this.#request.output, window } : undefined);
        const total = count(message.total_cost_usd);
        if (total) {
          this.#costBefore = total;
          if (typeof message.session_id === "string") {
            const remember = (k: string) => {
              costTotals.delete(k);
              costTotals.set(k, total);
            };
            remember(message.session_id);
            if (this.#lastMark) remember(`${message.session_id}\0${this.#lastMark}`);
            while (costTotals.size > 1_000) {
              const oldest = costTotals.keys().next().value;
              if (!oldest) break;
              costTotals.delete(oldest);
            }
          }
        }
        const spent = usage ? { usage } : {};
        if (stopped) return this.#sink.ended({ stopped: true, ...spent });
        if (message.subtype === "success" && !message.is_error) return this.#sink.ended(spent);
        const said = typeof message.result === "string" && message.result ? message.result : Array.isArray(message.errors) ? message.errors.join(" ") : "";
        const activeModel = this.#lastErrorModel ?? this.#request.model ?? this.#model ?? this.#start.model;
        const diagnostics = {
          provider: isOwnModel(this.#model ?? this.#start.model) ? "ohmygame" : "anthropic",
          ...(activeModel ? { model: activeModel } : {}),
          ...(this.#lastErrorStatus !== undefined ? { status: this.#lastErrorStatus } : {}),
          ...(this.#retries ? { retries: this.#retries } : {}),
          ...(this.#lastErrorCode ? { code: this.#lastErrorCode } : typeof message.subtype === "string" && message.subtype !== "success" ? { code: message.subtype } : {}),
          ...(said ? { detail: said } : {}),
        };
        // Its own words are "Please run /login", a command of its terminal.
        if (this.#signedOut) {
          this.#signedOut = false;
          return this.#sink.ended({ error: CLAUDE_SIGNED_OUT, signedOut: true, diagnostics, ...spent });
        }
        return this.#sink.ended({ error: said || `Claude Code ended the turn: ${message.subtype}.`, diagnostics, ...spent });
      }
    }
  }

  #handleSubagentAssistant(parentId: string, message: Message): void {
    const helper = this.#helpers.get(parentId);
    if (!helper) return;
    const content: Message[] = Array.isArray(message.message?.content) ? message.message.content : [];
    let latestActivity: ChatStep | undefined;
    let latestTitle: string | undefined;
    for (const block of content) {
      if (block.type !== "tool_use" || !block.name) continue;
      const title = describeTool(block.name, block.input ?? {}, this.#cwd);
      const step = toolStep(block.name, block.input ?? {}, this.#cwd);
      const entry: ChatHelperStep = { title, status: "running", step };
      helper.steps += 1;
      helper.recent.push(entry);
      if (helper.recent.length > 6) helper.recent.splice(0, helper.recent.length - 6);
      if (typeof block.id === "string" && block.id) helper.activeTools.set(block.id, entry);
      latestActivity = step;
      latestTitle = title;
    }
    if (!latestActivity && !latestTitle) return;
    this.#sink.helperProgress?.(parentId, {
      state: "running",
      ...(latestActivity ? { activity: latestActivity } : {}),
      ...(latestTitle ? { activityTitle: latestTitle } : {}),
      steps: helper.steps,
      recent: helper.recent.map((entry) => ({ ...entry })),
      lastActivityAt: new Date().toISOString(),
    });
  }

  #handleSubagentUser(parentId: string, message: Message): void {
    const helper = this.#helpers.get(parentId);
    if (!helper) return;
    const content: Message[] = Array.isArray(message.message?.content) ? message.message.content : [];
    let changed = false;
    for (const block of content) {
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      const active = helper.activeTools.get(block.tool_use_id);
      if (!active) continue;
      active.status = block.is_error ? "failed" : "done";
      helper.activeTools.delete(block.tool_use_id);
      changed = true;
    }
    if (!changed) return;
    const running = [...helper.activeTools.values()].at(-1);
    this.#sink.helperProgress?.(parentId, {
      state: "running",
      ...(running?.step ? { activity: running.step } : {}),
      ...(running?.title ? { activityTitle: running.title } : {}),
      steps: helper.steps,
      recent: helper.recent.map((entry) => ({ ...entry })),
      lastActivityAt: new Date().toISOString(),
    });
  }

  #handleTaskEvent(message: Message): void {
    const taskId = typeof message.task_id === "string" && message.task_id ? message.task_id : undefined;
    const toolId =
      (typeof message.tool_use_id === "string" && message.tool_use_id) ||
      (typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id) ||
      (taskId ? this.#taskToHelper.get(taskId) : undefined);
    if (!toolId) return;
    if (taskId) this.#taskToHelper.set(taskId, toolId);
    const helper = this.#helpers.get(toolId);
    if (!helper) return;
    const nowIso = new Date().toISOString();
    if (message.subtype === "task_started") {
      helper.taskTracked = true;
      const role = typeof message.task_type === "string" && message.task_type.trim() ? message.task_type.trim().slice(0, 80) : helper.step.helper?.role;
      const { name: _dropStart, ...rest } = helper.step;
      helper.step = { ...rest, helper: { ...(helper.step.helper ?? { mode: "tracked" }), mode: "tracked", ...(role ? { role } : {}) } };
      this.#sink.tool(toolId, helper.title, "running", undefined, helper.step);
      this.#sink.helperProgress?.(toolId, { state: "running", steps: helper.steps, recent: helper.recent.map((entry) => ({ ...entry })), lastActivityAt: nowIso });
      return;
    }
    if (message.subtype === "task_progress" || message.subtype === "task_updated") {
      const toolUses = count(message.usage?.tool_uses);
      if (toolUses > helper.steps) helper.steps = toolUses;
      const active = [...helper.activeTools.values()].at(-1);
      const lastTool = typeof message.last_tool_name === "string" && message.last_tool_name.trim() ? message.last_tool_name.trim() : undefined;
      const desc = typeof message.description === "string" && message.description.trim() ? message.description.trim().slice(0, 160) : undefined;
      const activityStep = active?.step ?? (lastTool ? toolStep(lastTool, {}, this.#cwd) : undefined);
      const activityTitle = active?.title ?? desc;
      this.#sink.helperProgress?.(toolId, {
        state: "running",
        ...(activityStep ? { activity: activityStep } : {}),
        ...(activityTitle ? { activityTitle } : {}),
        ...(helper.steps > 0 ? { steps: helper.steps } : {}),
        ...(helper.recent.length ? { recent: helper.recent.map((entry) => ({ ...entry })) } : {}),
        lastActivityAt: nowIso,
      });
      return;
    }
    if (message.subtype === "task_notification") {
      const rawStatus = String(message.status ?? "");
      const outcome: ChatHelperMeta["outcome"] =
        rawStatus === "completed"
          ? "completed"
          : rawStatus === "stopped" || rawStatus === "cancelled" || rawStatus === "interrupted"
            ? "interrupted"
            : "failed";
      const toolUses = count(message.usage?.tool_uses);
      if (toolUses > helper.steps) helper.steps = toolUses;
      const summary = [message.summary, message.result, message.error].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
      const { name: _dropStart, ...rest } = helper.step;
      const finishedStep: ChatStep = {
        ...rest,
        helper: {
          ...(helper.step.helper ?? { mode: "tracked" }),
          mode: "tracked",
          outcome,
          ...(helper.steps > 0 ? { steps: helper.steps } : {}),
          finishedAt: nowIso,
        },
      };
      this.#tools.delete(toolId);
      this.#helpers.delete(toolId);
      if (taskId) this.#taskToHelper.delete(taskId);
      this.#sink.helperProgress?.(toolId, null);
      this.#sink.tool(toolId, helper.title, outcome === "completed" ? "done" : "failed", summary, finishedStep);
    }
  }

  #commitTask(kind: "create" | "update", input: Message, result: string): void {
    if (kind === "create") {
      const fromResult = /Task\s+#?([a-z0-9_-]+)/i.exec(result)?.[1];
      const taskId = fromResult ?? (typeof input.id === "string" && input.id ? input.id : String(++this.#taskSeq));
      const label = typeof input.subject === "string" && input.subject.trim() ? input.subject.trim() : typeof input.description === "string" ? input.description.trim() : "";
      if (label) this.#tasks.set(taskId, { content: label, status: "pending" });
    } else {
      const taskId = typeof input.taskId === "string" ? input.taskId : typeof input.id === "string" ? input.id : "";
      if (!taskId) return;
      if (input.status === "deleted") this.#tasks.delete(taskId);
      else {
        const existing = this.#tasks.get(taskId);
        const nextStatus = input.status === "completed" || input.status === "in_progress" || input.status === "pending" ? input.status : (existing?.status ?? "pending");
        const nextContent = typeof input.subject === "string" && input.subject.trim() ? input.subject.trim() : existing?.content;
        if (nextContent) this.#tasks.set(taskId, { content: nextContent, status: nextStatus });
      }
    }
    this.#sink.todos?.(`todos-${this.#sends}`, todoList([...this.#tasks.values()], "content"));
  }

  async #answer(message: Message): Promise<void> {
    const request: Message = message.request ?? {};
    const reply = (response: Message) => this.#process.write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
    try {
      if (request.subtype !== "can_use_tool") {
        this.#process.write({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: `OhMyGame doesn't handle ${request.subtype}.` } });
        return;
      }
      const input: Message = request.input ?? {};
      if (request.tool_name === PLAN_TOOL) return reply({ behavior: "deny", message: PLAN_SHOWN });
      if (request.tool_name === QUESTION_TOOL) {
        // Questions with choices: the person's answers go back in the tool's input, by each question's words.
        const questions = agentQuestions(input.questions, "claude");
        if (!questions) return reply({ behavior: "deny", message: "OhMyGame couldn't show these questions as a card; ask them in your reply instead." });
        const answers = await this.#sink.questions(questions);
        if (!answers) return reply({ behavior: "deny", message: "The person skipped these questions, or the turn ended. No answer was given." });
        return reply({ behavior: "allow", updatedInput: { ...input, answers: Object.fromEntries(questions.map((question) => [question.question, (answers[question.id] ?? []).join(", ")])) } });
      }
      // OhMyGame's own MCP tools gate paid/public actions themselves in Chats.ask.
      if (isOhMyGameMcpTool(undefined, request.tool_name, request.tool_name === "Bash" ? String(input.command ?? "") : undefined, this.#start.ohmygameTools?.())) return reply({ behavior: "allow", updatedInput: input });
      const title = describeTool(request.tool_name, input, this.#cwd).replace(/^Ran /, "Run ").replace(/^Wrote /, "Write ").replace(/^Edited /, "Edit ").replace(/^Read /, "Read ").replace(/^Used /, "Use ");
      const detail = typeof request.description === "string" && request.description !== title ? request.description : undefined;
      const mcp = parseMcpTool(undefined, request.tool_name);
      const key =
        request.tool_name === "Bash" && typeof input.command === "string"
          ? commandPermissionKey("claude", input.command, this.#cwd)
          : EDITING_TOOLS.has(request.tool_name) && typeof (input.file_path ?? input.notebook_path) === "string"
            ? pathPermissionKey("claude", "edit", String(input.file_path ?? input.notebook_path))
            : mcp.tool
              ? mcpPermissionKey(mcp.server, mcp.tool)
              : `claude\0${request.tool_name}\0${JSON.stringify(input)}`;
      const answer = await this.#sink.confirm({ title, ...(detail ? { detail } : {}), always: true, key, step: toolStep(request.tool_name, input, this.#cwd) });
      if (answer === "no") return reply({ behavior: "deny", message: "The person said no." });
      const updatedPermissions = answer === "always" && Array.isArray(request.permission_suggestions) && request.permission_suggestions.length ? request.permission_suggestions : undefined;
      reply({ behavior: "allow", updatedInput: input, ...(updatedPermissions ? { updatedPermissions } : {}) });
    } catch {
      reply({ behavior: "deny", message: "OhMyGame couldn't answer this request." });
    }
  }
}

/** Reads a verified non-symlink markdown plan file confined to `~/.claude/plans` or the project folder. */
function readClaudePlanFile(filePath: string, cwd: string): string | undefined {
  if (!/\.md$/i.test(filePath) || !existsSync(filePath)) return undefined;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0 || info.size > 65_536) return undefined;
    const real = realpathSync(filePath);
    const allowedRoots = [cwd, path.join(os.homedir(), ".claude", "plans")];
    const allowed = allowedRoots.some((root) => {
      try {
        const resolved = realpathSync(root);
        return isWithinPath(resolved, real);
      } catch {
        return false;
      }
    });
    if (!allowed) return undefined;
    const text = readFileSync(real, "utf8").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/** Claude Code's own tools that change one file, named by `file_path` (`notebook_path`). */
const EDITING_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

const CLAUDE_WINDOWS: Record<string, number> = { five_hour: 300, seven_day: 7 * 24 * 60 };

/**
 * Claude Code's subscription windows from a `rate_limit_event` (as OhMyGame reads them): every window it tracks when
 * it reports them, else the one limiting now. Utilization is a fraction, and may pass 1.
 */
/**
 * Claude Code's subscription windows from its answer to `get_usage` (`rate_limits`; null with an API key): each one's
 * utilization is a percentage, and its reset an ISO time.
 */
export function claudeUsageLimits(rates: Message | null | undefined): AgentLimit[] {
  return Object.entries(CLAUDE_WINDOWS).flatMap(([name, minutes]): AgentLimit[] => {
    const window: Message | null | undefined = rates?.[name];
    if (typeof window?.utilization !== "number") return [];
    const resetsAt = typeof window.resets_at === "string" ? Math.floor(Date.parse(window.resets_at) / 1000) : typeof window.resets_at === "number" ? window.resets_at : Number.NaN;
    return [{ id: `claude/${name}`, usedPercent: Math.max(0, Math.min(100, window.utilization)), windowMinutes: minutes, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }];
  });
}

export function claudeLimits(info: Message | undefined): AgentLimit[] {
  const limit = (name: string, utilization: unknown, resetsAt: unknown): AgentLimit[] =>
    typeof utilization === "number" && CLAUDE_WINDOWS[name] ? [{ id: `claude/${name}`, usedPercent: Math.max(0, Math.min(100, utilization * 100)), windowMinutes: CLAUDE_WINDOWS[name], ...(typeof resetsAt === "number" ? { resetsAt } : {}) }] : [];
  const windows: Message | undefined = info?.unifiedWindows;
  const tracked = Object.keys(CLAUDE_WINDOWS).flatMap((name) => limit(name, windows?.[name]?.utilization, windows?.[name]?.resetsAt));
  if (tracked.length) return tracked;
  const fallback = limit(String(info?.rateLimitType), info?.utilization, info?.resetsAt);
  if (fallback.length) return fallback;
  if (info?.status === "rejected" && typeof info.resetsAt === "number") {
    const name = typeof info.rateLimitType === "string" && info.rateLimitType ? info.rateLimitType : "limit";
    const minutes = CLAUDE_WINDOWS[name];
    return [{ id: `claude/${name}`, usedPercent: 100, ...(minutes ? { windowMinutes: minutes } : {}), resetsAt: info.resetsAt }];
  }
  return [];
}
