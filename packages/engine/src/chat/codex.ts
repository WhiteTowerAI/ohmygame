// Drives Codex for a chat (H9): one `codex app-server` per chat, JSON-RPC a line at a time on stdin and stdout.
// The chat is a Codex thread in the project with the `workspace-write` sandbox (`on-request` approvals in
// `accept-edits` and `auto` mode so sandboxed commands needing network, local proxy, or outside-workspace access can
// escalate; `Chats.ask` auto-approves escalations in `auto` mode and prompts the person in `ask`/`accept-edits`). Codex's
// sandbox can't reach the engine on 127.0.0.1, so it uses OhMyGame through `omg mcp`, registered for this process
// with the chat's OMG_HOME and OMG_CHAT, so spending and publishing route through the chat as they do for Claude
// Code. The person's own Codex settings apply.
import { abortError, codexStoreDirs, envValue, spawnProgram, type Message } from "../core/process.ts";
import type { McpForAgent } from "../mcp/module.ts";
import { GATEWAY_KEY_VARIABLE, gatewayAccess, isOwnModel, ownModels, relayModel } from "../gateway/module.ts";
import { getPiBuiltinModelIndex } from "../providers/pi-runtime.ts";
import type { NativeAgentModelEfforts } from "../relay-catalog/project.ts";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROJECT_SKILLS, sameSkillFolder, stageSkills } from "../skills/library.ts";
import { DEFAULT_CHAT_PERMISSION, type ChatCommand, type ChatErrorDiagnostics, type ChatHelperMeta, type ChatHelperProgress, type ChatHelperStep, type ChatModel, type ChatModelSpeed, type ChatPermissionMode, type ChatQuestion, type ChatStep, type ChatUsage } from "@omg/protocol";
import { formatTokens, oneLine } from "./describe.ts";
import { hasSpend, totalTokens } from "./usage.ts";
import { type AgentDriver, type AgentLimit, AgentProcess, CHAT_INTRO, agentQuestions, chatApprovalInstructions, COMPACTION_STEP, COMPACTION_TITLE, mcpStep, shellStep, type DriverSink, findProgram, homeDir, type StartOptions, type UserMessage, attachedNote, effortsOf, type AgentInstall, couldNotRun, isFound, programOutput, programVersion, runOnce, todoList, withInstructions } from "./driver.ts";
import { commandPermissionKey, pathPermissionKey } from "./permissions.ts";
import { relativePath, shownPath } from "../core/relative.ts";
import { readCodexPicture, saveCodexPicture } from "../generate/codex-image.ts";

/**
 * Maps OhMyGame's unified permission mode to Codex's native approvalPolicy + sandbox mode.
 * `auto` keeps `on-request` inside `workspace-write` (not `never`) so commands needing network/proxy or
 * outside-workspace access can escalate out of the sandbox and be auto-approved centrally by `Chats.ask`.
 */
function codexPermission(mode: ChatPermissionMode): { approvalPolicy: "untrusted" | "on-request" | "never"; sandbox: "workspace-write" | "danger-full-access" } {
  switch (mode) {
    case "ask":
      return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
    case "accept-edits":
    case "auto":
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
    case "bypass":
      return { approvalPolicy: "never", sandbox: "danger-full-access" };
  }
}

/** Told to Codex on top of its own instructions. Agents read English. */
const INSTRUCTIONS = `${CHAT_INTRO} Use the ohmygame MCP tools for OhMyGame (media generation, playtesting with \`play\`, public web research with \`search\`; use MCP rather than shell \`omg\`). Use \`gen_image\` for project images (it can use Codex Image) instead of your built-in imagegen skill. ${chatApprovalInstructions("mcp")}`;

export interface CodexOptions {
  /** The program and its first arguments; by default `codex` found as `codexPath()` does. */
  command?: string[];
}

/**
 * Codex desktop's terminals mark their packaged process; a Codex this engine starts isn't that process, and
 * its Windows sandbox then refuses every command ("registered Core process has no package identity", #1806).
 */
export const CODEX_ENV: NodeJS.ProcessEnv = { CODEX_WINDOWS_REGISTERED_CORE: undefined };

/** Where Codex is: `OMG_CODEX`, the PATH, common installers, or bundled Codex desktop app locations. */
export function codexPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return findProgram(
    "codex",
    envValue(env, "OMG_CODEX", platform),
    () => {
      if (platform === "darwin") return ["/Applications/Codex.app/Contents/Resources", path.join(homeDir(env, platform), "Applications/Codex.app/Contents/Resources")];
      if (platform === "win32" && env === process.env && platform === process.platform) return codexStoreDirs();
      return [];
    },
    env,
    platform,
  );
}

/**
 * How long one OhMyGame tool call may take in a chat. A generation answers in that one call instead of a job id the
 * agent asks about again: every ask is another model request carrying the whole context. It covers waiting for the
 * person's yes too.
 */
const TOOL_WAIT_S = 540;

/** `-c` settings for this process: the engine as an MCP server that may run its tools without asking Codex's own approval. */
/**
 * For an `ohmygame/` model: a model provider of this process only (`-c`, the person's config.toml is untouched) at
 * the engine's gateway, speaking Responses, its key (the engine's token) read from GATEWAY_KEY_VARIABLE.
 */
export function gatewaySettings(start: Pick<StartOptions, "env" | "model">): { args: string[]; env: Record<string, string> } {
  if (!isOwnModel(start.model)) return { args: [], env: {} };
  const access = gatewayAccess(start.env.OMG_HOME ?? "");
  if (!access) throw new Error("OhMyGame's models need the engine running: run `omg`, then try again.");
  return {
    args: ["-c", `model_providers.ohmygame={ name = "OhMyGame", base_url = ${JSON.stringify(`${access.url}/v1`)}, env_key = "${GATEWAY_KEY_VARIABLE}", wire_api = "responses" }`, "-c", 'model_provider="ohmygame"'],
    env: { [GATEWAY_KEY_VARIABLE]: access.token },
  };
}

function mcpSettings(start: StartOptions): string[] {
  const omg = start.env.OMG_CLI ?? process.env.OMG_CLI ?? "omg";
  const env = Object.entries({ OMG_HOME: start.env.OMG_HOME, OMG_CHAT: start.env.OMG_CHAT, OMG_WAIT: String(TOOL_WAIT_S) })
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(",");
  return [
    `mcp_servers.ohmygame.command=${JSON.stringify(omg)}`,
    'mcp_servers.ohmygame.args=["mcp"]',
    `mcp_servers.ohmygame.env={${env}}`,
    // The engine asks the person itself about anything that spends or publishes.
    'mcp_servers.ohmygame.default_tools_approval_mode="approve"',
    `mcp_servers.ohmygame.tool_timeout_sec=${TOOL_WAIT_S + 60}`,
  ].flatMap((setting) => ["-c", setting]);
}

/**
 * The person's MCP servers for this process, as `-c mcp_servers.<name>.*` (config.toml is untouched), and the
 * environment that carries their values: a command's variables under their own names, passed on by `env_vars`; an
 * address's headers from OMG_MCP_* variables (`env_http_headers`). The person added them for their agents, so their
 * tools run without Codex asking (it would ask in a way OhMyGame can't answer yet).
 */
export function codexMcp(servers: McpForAgent[]): { args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const settings = servers.flatMap((server, index) => {
    const key = `mcp_servers.${server.name}`;
    if (server.command) {
      Object.assign(env, server.env);
      return [
        `${key}.command=${JSON.stringify(server.command)}`,
        `${key}.args=${JSON.stringify(server.args ?? [])}`,
        ...(Object.keys(server.env).length ? [`${key}.env_vars=${JSON.stringify(Object.keys(server.env))}`] : []),
        `${key}.default_tools_approval_mode="approve"`,
      ];
    }
    const headers = Object.entries(server.headers).map(([name, value], at) => {
      const variable = `OMG_MCP_${index}_H${at}`;
      env[variable] = value;
      return `${JSON.stringify(name)} = ${JSON.stringify(variable)}`;
    });
    return [`${key}.url=${JSON.stringify(server.url)}`, ...(headers.length ? [`${key}.env_http_headers={ ${headers.join(", ")} }`] : []), `${key}.default_tools_approval_mode="approve"`];
  });
  return { args: settings.flatMap((setting) => ["-c", setting]), env };
}

/** A shell command as the person typed it: without the `zsh -lc '…'` Codex wraps it in. */
function command(text: unknown): string {
  const raw = String(text ?? "");
  const wrapped = /^\S*\/?(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/.exec(raw);
  const line = (wrapped ? wrapped[2]! : raw).split("\n")[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * A command's step: what Codex says it does when that is one read, search or listing (its `commandActions`), else the
 * command line.
 */
function commandStep(text: unknown, actions?: unknown, cwd?: string): ChatStep {
  const only = Array.isArray(actions) && actions.length === 1 ? (actions[0] as Message) : undefined;
  const file = (value: unknown) => (typeof value === "string" && value ? (cwd && path.isAbsolute(value) ? relativePath(cwd, value) || "." : value) : undefined);
  const step = (action: ChatStep["action"], target?: string): ChatStep => (target ? { action, target } : { action });
  if (only?.type === "read") return step("read", file(only.path) ?? file(only.name));
  if (only?.type === "search") return step("search", typeof only.query === "string" && only.query ? only.query.slice(0, 300) : undefined);
  if (only?.type === "listFiles") return step("list", file(only.path));
  const raw = String(text ?? "");
  const wrapped = /^\S*\/?(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/.exec(raw);
  return shellStep(wrapped ? wrapped[2]! : raw);
}

/** What an MCP call returned, as text: its text parts, else its error. */
const mcpResult = (item: Message): string => {
  const content: Message[] = Array.isArray(item.result?.content) ? item.result.content : [];
  const text = content.map((part) => (part?.type === "text" ? String(part.text ?? "") : "")).join("\n").trim();
  return text || String(item.error?.message ?? "").trim();
};

/** Safe title and structured step for a Codex `mcpToolCall` item, guarding against missing fields on early started events. */
function codexMcpCall(item: Message): { title: string; step: ChatStep } {
  const server = typeof item.server === "string" ? item.server.trim() : "";
  const tool = typeof item.tool === "string" ? item.tool.trim() : "";
  const title = server === "ohmygame" ? `Used OhMyGame: ${tool || "tool"}` : server || tool ? `Used ${[server, tool].filter(Boolean).join(" ")}` : "Used a tool";
  return { title, step: mcpStep(server, tool, item.arguments) };
}

interface SharedCodexProbe {
  session: CodexSession;
  failed: Promise<{ why?: string }>;
  refs: number;
}

/** In-flight read-only Codex probes shared only by concurrent `models` + `limits` callers (closed immediately when `refs` hits 0). */
const sharedProbes = new Map<string, SharedCodexProbe>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const MODELS_TIMEOUT_MS = 20_000;
const PROBE_AUX_TIMEOUT_MS = 5_000;
const TRANSIENT_TURN_REJECTION = /\b(?:turn\s+(?:already\s+)?(?:in\s+progress|active|running|interrupt(?:ing|ed)?)|active\s+turn|busy|previous\s+turn|still\s+(?:running|finishing|cancelling|interrupting)|expectedTurnId|turn\s+mismatch)\b/i;
const MISSING_THREAD_REJECTION = /\b(?:thread\s+not\s+found|unknown\s+thread|no\s+such\s+thread|invalid\s+thread|thread\s+(?:closed|expired))\b/i;
const UNSUPPORTED_GOAL_REJECTION = /\b(?:unknown\s+variant|method\s+not\s+found|doesn't\s+know)\b/i;
const NO_GOAL_REJECTION = /\bno\s+goal\s+exists\b/i;
const MAX_GOAL_OBJECTIVE_CHARS = 4_000;
const GOAL_WAIT_PROBE_MS = 2_500;
const GOAL_WAIT_MAX_IDLE_MS = 60_000;
const GOAL_WAIT_MAX_PROBE_ERRORS = 2;

type CodexGoalStatus = "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";

interface CodexGoal {
  objective: string;
  status: CodexGoalStatus;
  tokensUsed?: number;
  tokenBudget?: number;
  timeUsedSeconds?: number;
  updatedAt?: number;
}

const GOAL_STATUS: Record<CodexGoalStatus, { label: string; title: string; stepStatus: "running" | "done" | "failed" }> = {
  active: { label: "active", title: "Working on goal", stepStatus: "running" },
  complete: { label: "complete", title: "Goal complete", stepStatus: "done" },
  paused: { label: "paused", title: "Goal paused", stepStatus: "done" },
  blocked: { label: "blocked", title: "Goal blocked", stepStatus: "failed" },
  usageLimited: { label: "usage limited", title: "Goal paused: usage limit reached", stepStatus: "failed" },
  budgetLimited: { label: "budget limited", title: "Goal paused: token budget reached", stepStatus: "failed" },
};

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

function parseCodexGoal(raw: unknown): CodexGoal | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const goal = raw as Message;
  const objective = typeof goal.objective === "string" ? goal.objective.trim() : "";
  const status = typeof goal.status === "string" && goal.status in GOAL_STATUS ? (goal.status as CodexGoalStatus) : undefined;
  if (!objective || !status) return undefined;
  const tokensUsed = positiveNumber(goal.tokensUsed);
  const tokenBudget = positiveNumber(goal.tokenBudget);
  const timeUsedSeconds = positiveNumber(goal.timeUsedSeconds);
  const updatedAt = positiveNumber(goal.updatedAt);
  return {
    objective,
    status,
    ...(tokensUsed ? { tokensUsed } : {}),
    ...(tokenBudget ? { tokenBudget } : {}),
    ...(timeUsedSeconds ? { timeUsedSeconds } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function formatGoalDuration(seconds: number): string {
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function formatGoalUsage(goal: CodexGoal): string {
  const parts: string[] = [];
  if (goal.tokensUsed) {
    parts.push(goal.tokenBudget ? `${formatTokens(goal.tokensUsed)} / ${formatTokens(goal.tokenBudget)} tokens` : `${formatTokens(goal.tokensUsed)} tokens`);
  } else if (goal.tokenBudget) {
    parts.push(`budget ${formatTokens(goal.tokenBudget)} tokens`);
  }
  if (goal.timeUsedSeconds) parts.push(formatGoalDuration(goal.timeUsedSeconds));
  return parts.join(" · ");
}

function formatGoalSummary(goal: CodexGoal | undefined, prefix = "Goal"): string {
  if (!goal) return "No goal is set on this chat. Use `/goal <objective>` to start one.";
  const usage = formatGoalUsage(goal);
  return `${prefix} (${GOAL_STATUS[goal.status].label}): ${goal.objective}${usage ? `\n${usage}` : ""}`;
}

/** Keeps an attached-file note from pushing an otherwise valid objective past Codex's 4,000-char limit. */
function fitGoalObjective(argument: string, note: string): string {
  if (!note) return argument;
  const combined = argument + note;
  if (Array.from(combined).length <= MAX_GOAL_OBJECTIVE_CHARS) return combined;
  if (Array.from(argument).length <= MAX_GOAL_OBJECTIVE_CHARS) return argument;
  return combined;
}

/**
 * Runs `ask` against a short-lived read-only `codex app-server` (no model request is made), sharing one process
 * across concurrent callers with matching keys (unless ephemeral `skills` staging is passed) and closing it as soon
 * as the last in-flight caller finishes.
 */
async function askingShared<T>(
  program: string,
  first: string[],
  start: Omit<StartOptions, "resume" | "model"> & { signal?: AbortSignal },
  what: string,
  ask: (request: (method: string, params: Message, timeout?: number) => Promise<Message>) => Promise<T>,
): Promise<T> {
  if (start.signal?.aborted) throw abortError(start.signal);
  const probeKey = start.skills
    ? undefined
    : `${program}\0${first.join("\0")}\0${start.cwd}\0${start.env.OMG_HOME ?? ""}\0${start.env.CODEX_HOME ?? ""}\0${start.env.PATH ?? ""}`;
  const evict = (target: SharedCodexProbe) => {
    if (probeKey && sharedProbes.get(probeKey) === target) sharedProbes.delete(probeKey);
  };
  let probe = probeKey ? sharedProbes.get(probeKey) : undefined;
  if (!probe) {
    const child = spawnProgram(program, [...first, "app-server"], {
      cwd: start.cwd,
      env: { ...process.env, ...start.env, ...CODEX_ENV },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let reportExit!: (why?: string) => void;
    const created: SharedCodexProbe = {
      session: undefined as unknown as CodexSession,
      failed: new Promise<{ why?: string }>((resolve) => {
        reportExit = (why) => {
          evict(created);
          resolve({ why });
        };
      }),
      refs: 0,
    };
    created.session = new CodexSession(
      child,
      program,
      start,
      { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended() {}, exited: (why) => reportExit(why) },
      false,
    );
    if (probeKey) sharedProbes.set(probeKey, created);
    probe = created;
  }
  const active = probe;
  active.refs++;
  let aborted = false;
  let onAbort: (() => void) | undefined;
  const abortPromise = start.signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          aborted = true;
          evict(active);
          reject(abortError(start.signal!));
        };
        start.signal!.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  abortPromise?.catch(() => {});
  const failForCaller = active.failed.then((reason): never => {
    throw new Error(reason.why ?? `Codex quit before listing its ${what}.`);
  });
  failForCaller.catch(() => {});
  const race = <R>(work: Promise<R>): Promise<R> =>
    abortPromise ? Promise.race([work, failForCaller, abortPromise]) : Promise.race([work, failForCaller]);
  try {
    return await race(
      ask((method, params, timeout = MODELS_TIMEOUT_MS) => {
        if (aborted) return Promise.reject(abortError(start.signal!));
        return race(
          active.session.request(method, params, timeout).catch((cause) => {
            evict(active);
            throw cause;
          }),
        );
      }),
    );
  } finally {
    if (onAbort && start.signal) start.signal.removeEventListener("abort", onAbort);
    active.refs--;
    if (active.refs === 0) {
      evict(active);
      await active.session.close();
    }
  }
}

/** The person's enabled Skills for `cwd`, from `skills/list`. */
async function enabledSkills(request: (method: string, params: Message, timeout?: number) => Promise<Message>, cwd: string): Promise<Message[]> {
  const listed = await request("skills/list", { cwds: [cwd] });
  const entries: Message[] = Array.isArray(listed.data) ? listed.data : [];
  return entries.flatMap((entry) => (Array.isArray(entry.skills) ? (entry.skills as Message[]) : [])).filter((skill) => skill.enabled !== false && typeof skill.name === "string" && typeof skill.path === "string");
}

/**
 * Probes whether this Codex app-server enables the `goals` experimental feature (`experimentalFeature/list`)
 * without creating a thread or scanning rollout files.
 */
async function supportsGoals(request: (method: string, params: Message, timeout?: number) => Promise<Message>): Promise<boolean> {
  try {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const listed = await request("experimentalFeature/list", { limit: 100, ...(cursor ? { cursor } : {}) }, PROBE_AUX_TIMEOUT_MS);
      const features: Message[] = Array.isArray(listed.data) ? (listed.data as Message[]) : [];
      const goals = features.find((feature) => feature?.name === "goals");
      if (goals) return goals.enabled === true;
      cursor = typeof listed.nextCursor === "string" && listed.nextCursor ? listed.nextCursor : undefined;
      if (!cursor) return false;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * The commands of Codex's own app a chat can use, as its app-server runs them: `/review` is `review/start`,
 * `/compact` is `thread/compact/start`, `/init` asks for AGENTS.md, and `/goal` (codex-cli 0.177+) runs
 * `thread/goal/*` when supported and enabled.
 */
const CODEX_BUILT_INS: ChatCommand[] = [
  { name: "review", description: "Review the code for bugs: the uncommitted changes in a Git project, else the game's code", argument: "[what to look at]" },
  { name: "compact", description: "Free up context by summarizing the conversation so far" },
  { name: "init", description: "Write AGENTS.md: notes on this project for coding agents" },
];

const CODEX_GOAL_COMMAND: ChatCommand = {
  name: "goal",
  description: "Work autonomously toward a goal until complete, or check, pause, resume, or clear it",
  argument: "<objective | status | pause | resume | clear>",
};

const INIT_PROMPT =
  "Create or update AGENTS.md in the project folder: short notes for coding agents working on this project (what it is, code layout, how to run and verify it, and key conventions). Preserve existing project-specific notes and keep it under 60 lines.";

/** Codex's `/` commands: its own that work here, then its Skills (one named as a built-in is left out). */
function listCommands(program: string, first: string[], start: Omit<StartOptions, "resume" | "model"> & { signal?: AbortSignal }): Promise<ChatCommand[]> {
  return askingShared(program, first, start, "Skills", async (request) => {
    const [skills, goals] = await Promise.all([enabledSkills(request, start.cwd), supportsGoals(request)]);
    const builtIns = goals ? [...CODEX_BUILT_INS, CODEX_GOAL_COMMAND] : CODEX_BUILT_INS;
    return [
      ...builtIns,
      ...skills
        .filter((skill) => !builtIns.some((command) => command.name === skill.name))
        .map((skill) => {
          const description = [skill.interface?.shortDescription, skill.shortDescription, skill.description].find((text) => typeof text === "string" && text);
          return { name: String(skill.name), ...(description ? { description: String(description) } : {}) };
        }),
    ];
  });
}

/** Codex's models for this person, from `model/list`. */
function listModels(
  program: string,
  first: string[],
  start: Omit<StartOptions, "resume" | "model"> & { signal?: AbortSignal },
): Promise<{ models: ChatModel[]; nativeEfforts: Map<string, NativeAgentModelEfforts>; configuredEffort?: string }> {
  return askingShared(program, first, start, "models", async (request) => {
    // A thread starts at the person's model_reasoning_effort when config.toml sets one, whatever the model's own
    // default: that is the level a chat with none chosen thinks at, so the picker says it.
    const config = await request("config/read", { cwd: start.cwd }, PROBE_AUX_TIMEOUT_MS).catch(() => undefined);
    const configured = typeof config?.config?.model_reasoning_effort === "string" ? (config.config.model_reasoning_effort as string) : undefined;
    const configuredSpeed = typeof config?.config?.service_tier === "string" && config.config.service_tier.trim() ? (config.config.service_tier as string).trim() : undefined;
    const configuredModel = typeof config?.config?.model === "string" && config.config.model.trim() ? (config.config.model as string).trim() : undefined;
    const models: ChatModel[] = [];
    const nativeEfforts = new Map<string, NativeAgentModelEfforts>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const listed = await request("model/list", { limit: 100, ...(cursor ? { cursor } : {}) });
      for (const model of Array.isArray(listed.data) ? (listed.data as Message[]) : [])
        if (typeof model.id === "string" && !model.hidden) {
          const supported = levels(model);
          const effortInfo = effortsOf(supported);
          const defaultInfo = defaultEffort(model, effortInfo.efforts ?? [], configured);
          const nativeEntry: NativeAgentModelEfforts =
            Array.isArray(model.supportedReasoningEfforts) && !effortInfo.efforts
              ? { supportsEffort: false }
              : effortInfo.efforts
                ? { supportsEffort: true, efforts: effortInfo.efforts, ...(defaultInfo.defaultEffort ? { defaultEffort: defaultInfo.defaultEffort } : {}) }
                : {};
          if (nativeEntry.supportsEffort !== undefined) {
            nativeEfforts.set(model.id.trim().toLowerCase(), nativeEntry);
            if (typeof model.model === "string" && model.model.trim()) {
              nativeEfforts.set(model.model.trim().toLowerCase(), nativeEntry);
            }
          }
          const tiers = speedsOf(model.serviceTiers);
          models.push({
            id: model.id,
            title: typeof model.displayName === "string" ? model.displayName : model.id,
            ...(typeof model.description === "string" ? { description: model.description } : {}),
            ...(model.isDefault ? { default: true } : {}),
            ...effortInfo,
            ...defaultInfo,
            ...tiers,
            ...(tiers.speeds ? defaultSpeed(model, tiers.speeds, configuredSpeed) : {}),
          });
        }
      cursor = typeof listed.nextCursor === "string" && listed.nextCursor ? listed.nextCursor : undefined;
      if (!cursor) break;
    }
    if (configuredModel && !models.some((model) => model.id === configuredModel)) {
      for (const model of models) delete model.default;
      models.unshift({ id: configuredModel, title: configuredModel, default: true });
    }
    return { models, nativeEfforts, ...(configured ? { configuredEffort: configured } : {}) };
  });
}

/** A model's reasoning levels, as `model/list` gives them. */
function levels(model: Message): unknown[] {
  return Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts.map((each: Message) => each?.reasoningEffort) : [];
}

/** The level a thread on `model` starts at: the person's configured one when the model has it, else the model's own if supported. */
function defaultEffort(model: Message, supported: readonly string[], configured: string | undefined): { defaultEffort?: string } {
  if (configured && supported.includes(configured)) return { defaultEffort: configured };
  const modelDefault = typeof model.defaultReasoningEffort === "string" ? model.defaultReasoningEffort : undefined;
  return modelDefault && supported.includes(modelDefault) ? { defaultEffort: modelDefault } : {};
}

/** Selectable speed tiers a model reports in `model/list` (`serviceTiers`), e.g. `priority` (Fast) and `ultrafast`. */
function speedsOf(raw: unknown): { speeds?: ChatModelSpeed[] } {
  if (!Array.isArray(raw)) return {};
  const seen = new Set<string>();
  const speeds: ChatModelSpeed[] = [];
  for (const tier of raw as Message[]) {
    const id = typeof tier?.id === "string" ? tier.id.trim() : "";
    if (!id || !/^[a-z0-9_-]{1,32}$/i.test(id) || /^(default|standard)$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = typeof tier.name === "string" && tier.name.trim() ? tier.name.trim() : id;
    const description = typeof tier.description === "string" && tier.description.trim() ? tier.description.trim() : undefined;
    speeds.push({ id, label, ...(description ? { description } : {}) });
  }
  return speeds.length ? { speeds } : {};
}

/** The speed tier a thread on `model` starts at: the person's configured `service_tier` when supported, else the catalog default. */
function defaultSpeed(model: Message, speeds: readonly ChatModelSpeed[], configured: string | undefined): { defaultSpeed?: string } {
  const candidate = configured ?? (typeof model.defaultServiceTier === "string" ? model.defaultServiceTier.trim() : undefined);
  return candidate && speeds.some((tier) => tier.id === candidate) ? { defaultSpeed: candidate } : {};
}

/** Strips a TOML inline comment outside quoted strings. */
function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < line.length; index++) {
    const ch = line[index]!;
    if (quote) {
      if (ch === "\\" && quote === '"') index++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, index);
    }
  }
  return line;
}

/** Parses a quoted TOML string literal, returning undefined for non-string values. */
function tomlString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) return trimmed.slice(1, -1);
  return undefined;
}

/** Extracts string values from a single-line TOML inline table (`{ k = "v", ... }`). */
function tomlInlineTableValues(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  const inner = trimmed.slice(1, -1);
  const values: string[] = [];
  for (const part of inner.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const value = tomlString(part.slice(eq + 1));
    if (value?.trim()) values.push(value.trim());
  }
  return values;
}

/**
 * Checks whether Codex is configured to authenticate without `codex login`:
 * a custom `model_provider` in `config.toml` (`requires_openai_auth = false`, a set `env_key`,
 * `experimental_bearer_token`, or configured auth headers), or `OPENAI_API_KEY` for the default provider.
 */
export async function codexCustomAuth(
  codexHome: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ signedIn: true; detail: string } | undefined> {
  const text = codexHome ? await readFile(path.join(codexHome, "config.toml"), "utf8").catch(() => undefined) : undefined;
  let section = "";
  let selectedProvider: string | undefined;
  const providers = new Map<
    string,
    { name?: string; requiresOpenaiAuth?: boolean; envKey?: string; bearerToken?: string; hasHttpHeaders?: boolean; envHeaderVars: string[] }
  >();
  if (text) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = stripTomlComment(rawLine).trim();
      if (!line) continue;
      const header = /^\[([^\]]+)\]$/.exec(line);
      if (header) {
        section = header[1]!.trim();
        continue;
      }
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (!section) {
        if (key === "model_provider") selectedProvider = tomlString(value);
        continue;
      }
      const subtable = /^model_providers\.(.+?)\.(http_headers|env_http_headers)$/.exec(section);
      if (subtable) {
        const id = tomlString(subtable[1]!.trim()) ?? subtable[1]!.trim();
        const entry = providers.get(id) ?? { envHeaderVars: [] };
        const parsed = tomlString(value)?.trim();
        if (subtable[2] === "http_headers" && parsed) entry.hasHttpHeaders = true;
        else if (subtable[2] === "env_http_headers" && parsed) entry.envHeaderVars.push(parsed);
        providers.set(id, entry);
        continue;
      }
      const match = /^model_providers\.(.+)$/.exec(section);
      if (!match) continue;
      const rawId = match[1]!.trim();
      const id = tomlString(rawId) ?? rawId;
      const entry = providers.get(id) ?? { envHeaderVars: [] };
      if (key === "name") entry.name = tomlString(value);
      else if (key === "requires_openai_auth") entry.requiresOpenaiAuth = value === "true" ? true : value === "false" ? false : undefined;
      else if (key === "env_key") entry.envKey = tomlString(value);
      else if (key === "experimental_bearer_token") entry.bearerToken = tomlString(value);
      else if (key === "http_headers" && tomlInlineTableValues(value).length > 0) entry.hasHttpHeaders = true;
      else if (key === "env_http_headers") entry.envHeaderVars.push(...tomlInlineTableValues(value));
      providers.set(id, entry);
    }
  }
  if (selectedProvider) {
    const custom = providers.get(selectedProvider);
    if (custom) {
      const hasEnvKey = Boolean(custom.envKey && env[custom.envKey]?.trim());
      const hasBearer = Boolean(custom.bearerToken?.trim());
      const hasEnvHeader = custom.envHeaderVars.some((name) => Boolean(env[name]?.trim()));
      if (custom.requiresOpenaiAuth === false || hasEnvKey || hasBearer || custom.hasHttpHeaders || hasEnvHeader) {
        return { signedIn: true, detail: custom.name?.trim() || selectedProvider };
      }
    }
    if (selectedProvider === "openai" && env.OPENAI_API_KEY?.trim()) {
      return { signedIn: true, detail: custom?.name?.trim() || "API key" };
    }
    return undefined;
  }
  if (env.OPENAI_API_KEY?.trim()) return { signedIn: true, detail: "API key" };
  return undefined;
}

/** From github.com/openai/codex: npm works wherever Node does (Homebrew: `brew install --cask codex`). */
export const CODEX_INSTALL: AgentInstall = {
  command: "npm install -g @openai/codex",
  url: "https://github.com/openai/codex",
  signIn: "codex login",
  update: "npm install -g @openai/codex@latest",
};

export function codexDriver(options: CodexOptions = {}): AgentDriver {
  return {
    title: "Codex",
    instructions: INSTRUCTIONS,
    forks: "through",
    plans: true,
    steers: true,
    usesMcp: true,
    install: CODEX_INSTALL,
    installed: () => Boolean(options.command) || isFound(codexPath()),
    program: () => options.command?.[0] ?? codexPath(),
    version() {
      const [program, ...first] = options.command ?? [codexPath()];
      return programVersion(program!, [...first, "--version"], { ...process.env, ...CODEX_ENV });
    },
    async auth() {
      const [program, ...first] = options.command ?? [codexPath()];
      const said = await programOutput(program!, [...first, "login", "status"], { ...process.env, ...CODEX_ENV });
      if (!said) return undefined;
      if (/not logged in/i.test(said.text)) {
        const codexHome = process.env.CODEX_HOME ?? (options.command ? undefined : path.join(os.homedir(), ".codex"));
        const env = options.command && !process.env.CODEX_HOME ? {} : process.env;
        const custom = await codexCustomAuth(codexHome, env);
        return custom ?? { signedIn: false };
      }
      if (!/logged in/i.test(said.text)) return undefined;
      const detail = /chatgpt/i.test(said.text) ? "ChatGPT" : /api[\s_-]?key/i.test(said.text) ? "API key" : undefined;
      return { signedIn: true, ...(detail ? { detail } : {}) };
    },
    async models(start) {
      const [program, ...first] = options.command ?? [codexPath()];
      // OhMyGame's OpenAI models after its own: paid from the OhMyGame account, through the engine's gateway.
      const [{ models, nativeEfforts, configuredEffort }, builtinIndex] = await Promise.all([
        listModels(program!, first, start),
        getPiBuiltinModelIndex().catch(() => undefined),
      ]);
      return [...models, ...ownModels(start.env.OMG_HOME, "codex", { nativeEfforts, configuredEffort, builtinIndex })];
    },
    commands(start) {
      const [program, ...first] = options.command ?? [codexPath()];
      return listCommands(program!, first, start);
    },
    limits(start) {
      const [program, ...first] = options.command ?? [codexPath()];
      // Signed in with an API key, there is no ChatGPT subscription to read: no windows; transient errors propagate so live limits stay.
      return askingShared(program!, first, start, "usage limits", (request) =>
        request("account/rateLimits/read", {}).then(codexLimits, (cause: Error) => {
          if (/chatgpt|api[\s_-]?key|not logged in|auth.*required|unauthorized/i.test(cause.message)) return [];
          throw cause;
        }),
      );
    },
    answer(answer) {
      const [program, ...first] = options.command ?? [codexPath()];
      const args = (out: string) => [...first, "exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-c", 'model_reasoning_effort="low"', "-o", out, answer.prompt];
      return runOnce(program!, args, { ...answer, env: { ...answer.env, ...CODEX_ENV }, title: "Codex" }, (_stdout, out) => readFile(out, "utf8"));
    },
    start(start, sink) {
      const [program, ...first] = options.command ?? [codexPath()];
      const gateway = gatewaySettings(start);
      const mcp = codexMcp(start.mcp ?? []);
      const child = spawnProgram(
        program!,
        [...first, "app-server", "-c", "features.default_mode_request_user_input=true", ...mcpSettings(start), ...mcp.args, ...gateway.args],
        { cwd: start.cwd, env: { ...process.env, ...start.env, ...mcp.env, ...gateway.env, ...CODEX_ENV }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" },
      );
      return new CodexSession(child, program!, start, sink);
    },
  };
}

/** Codex's token breakdown (`inputTokens` counts the cached ones too) as a chat's usage. */
function codexUsage(value: Message | undefined): ChatUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const count = (field: unknown) => (typeof field === "number" && Number.isFinite(field) && field > 0 ? field : 0);
  const cached = count(value.cachedInputTokens);
  return { input: Math.max(0, count(value.inputTokens) - cached), output: count(value.outputTokens), cacheRead: cached, cacheWrite: count(value.cacheWriteInputTokens) };
}

const minus = (after: ChatUsage, before: ChatUsage): ChatUsage => ({
  input: Math.max(0, after.input - before.input),
  output: Math.max(0, after.output - before.output),
  cacheRead: Math.max(0, after.cacheRead - before.cacheRead),
  cacheWrite: Math.max(0, after.cacheWrite - before.cacheWrite),
});

class CodexSession {
  readonly #process: AgentProcess;
  readonly #sink: DriverSink;
  readonly #cwd: string;
  /** Agent messages whose text came as deltas. */
  readonly #streamed = new Set<string>();
  readonly #ready: Promise<string>;
  #next = 0;
  #threadId: string | undefined;
  #turn: string | undefined;
  /** The turn that ended last: one whose answer comes after its end isn't running. */
  #ended: string | undefined;
  #turnSeq = 0;
  #inTurn = false;
  /** True only after turn setup finishes and the turn's token baseline has been snapshotted for its RPC. */
  #turnActive = false;
  #turnWaitMode: "none" | "named" | "unnamed" = "none";
  #finishing = false;
  readonly #ignoredTurns = new Set<string>();
  readonly #completedTurns = new Map<string, Message>();
  readonly #pendingImages = new Map<string, Promise<void>>();
  readonly #subagentCalls = new Map<string, { toolId: string; title: string; step: ChatStep; receivers: string[] }>();
  readonly #pendingSpawnCalls: string[] = [];
  readonly #earlySubagentEvents = new Map<string, { item: Message; turnId?: string }[]>();
  readonly #subagentThreads = new Map<string, { toolId: string; title: string; step: ChatStep; settled?: "done" | "failed"; detail?: string; steps: number; recent: ChatHelperStep[]; activeItems: Map<string, ChatHelperStep> }>();
  #subagentSeq = 0;
  readonly #asyncQuestions = new Map<string, { item: Message; text: string; state: "pending" | "open" | "answered" | "fallback"; delivery?: Promise<void> }>();
  readonly #pendingServerRequests = new Map<string, symbol>();
  /** The thread's token total as Codex last reported it, and what it was when this turn started. */
  #total: ChatUsage | undefined;
  #base: ChatUsage | undefined;
  /** How full the thread's context was at its last request (`thread/tokenUsage/updated`). */
  #context: ChatUsage["context"];
  /** The thread's model as Codex names it, and its collaboration mode: plan mode needs the model said with it. */
  #model: string | undefined;
  /** The last model id requested by a turn before `relayModel` strips any `ohmygame/` prefix. */
  #requestedModel: string | undefined;
  #mode: "plan" | "default" = "default";
  /** The effort the thread started at (its own), and the one a message set since; undefined: its own. */
  #ownEffort: string | undefined;
  #effort: string | undefined;
  /** Thread-level serviceTier last applied via `thread/settings/update` (cleared when omitted on a later turn). */
  #speed: string | undefined;
  #stopWanted = false;
  #interrupting: Promise<void> | undefined;
  #resumeLost = false;
  #goalResumeLost = false;
  #planText = "";
  #retries = 0;
  #permission: ChatPermissionMode;
  #appliedPermission: ChatPermissionMode;
  #permissionSyncSeq = 0;
  #permissionChain: Promise<void> = Promise.resolve();
  /** Resolved `workspaceWrite` SandboxPolicy returned by Codex on thread open/resume, restored when leaving `bypass`. */
  #workspaceSandbox: Message | undefined;
  /** The thread's current native goal (`thread/goal/*`), and the single in-place step row tracking it during a run. */
  #goal: CodexGoal | undefined;
  #goalStepId: string | undefined;
  #goalLastTurn: Message | undefined;
  #goalWaitTimer: ReturnType<typeof setTimeout> | undefined;
  #goalWaitGen = 0;
  #goalSetting = false;
  #goalsSupported: boolean | undefined;
  readonly #start: StartOptions;

  /** `thread`: false for a process that only answers requests, like listing models. */
  #skills: StartOptions["skills"];

  constructor(child: ChildProcess, program: string, start: StartOptions, sink: DriverSink, thread = true) {
    this.#start = start;
    this.#permission = start.permission ?? DEFAULT_CHAT_PERMISSION;
    this.#appliedPermission = this.#permission;
    this.#sink = sink;
    this.#cwd = start.cwd;
    this.#process = new AgentProcess(child, { title: "Codex", notRun: (cause) => couldNotRun("Codex", program, cause, CODEX_INSTALL, "OMG_CODEX"), record: (message) => this.#handle(message), exited: (why) => sink.exited(why) });
    this.#skills = start.skills;
    this.#ready = thread ? this.#open(start) : this.#handshake(MODELS_TIMEOUT_MS).then(() => "");
    this.#ready.catch(() => {});
  }

  /** Starts Codex's side: the handshake, then the chat's thread, resumed when it has one. */
  async #handshake(timeout?: number): Promise<void> {
    await this.#request(
      "initialize",
      {
        clientInfo: { name: "ohmygame", title: "OhMyGame", version: "0.1.0" },
        capabilities: {
          experimentalApi: true,
          extensions: {
            "openai/standard-form-input": {},
            "openai/form": {},
          },
        },
      },
      undefined,
      timeout,
    );
    this.#notify("initialized");
    // OhMyGame's Skills and the ones for every project, copied to a folder Codex is told to look in too; a project's
    // .agents/skills it reads itself, and an identical user-level copy (`omg setup`) already enabled in Codex is skipped
    // so Codex does not load two `ohmygame` Skills. A Codex without `skills/extraRoots/set` goes on without them.
    const skills = this.#skills;
    if (skills) {
      const effectiveEnv = { ...process.env, ...this.#start.env };
      const own = path.join(this.#cwd, PROJECT_SKILLS);
      const candidates = skills.folders.filter((folder) => path.dirname(folder) !== own);
      const nativeRoots = [
        path.join(homeDir(effectiveEnv), PROJECT_SKILLS),
        path.join(effectiveEnv.CODEX_HOME ?? path.join(homeDir(effectiveEnv), ".codex"), "skills"),
      ];
      const possibleDuplicates = candidates.filter((folder) => {
        const name = path.basename(folder);
        return nativeRoots.some((root) => sameSkillFolder(folder, path.join(root, name)));
      });
      let nativeSkills: Message[] | undefined;
      if (possibleDuplicates.length) {
        nativeSkills = await enabledSkills((method, params) => this.#request(method, params), this.#cwd).catch(() => undefined);
      }
      const toStage = candidates.filter((folder) => {
        if (!nativeSkills) return true;
        const name = path.basename(folder);
        return !nativeSkills.some((skill) => skill.name === name && sameSkillFolder(folder, path.dirname(String(skill.path))));
      });
      if (stageSkills(toStage, skills.staging).length) await this.#request("skills/extraRoots/set", { extraRoots: [skills.staging] }).catch(() => {});
    }
  }

  async #open(start: StartOptions): Promise<string> {
    await this.#handshake();
    const openedPermission = this.#permission;
    const { approvalPolicy, sandbox } = codexPermission(openedPermission);
    const settings = { cwd: start.cwd, approvalPolicy, sandbox, developerInstructions: withInstructions(INSTRUCTIONS, start), ...(start.model ? { model: relayModel(start.model) } : {}) };
    let thread: Message | undefined;
    // Going back: a new thread with the old one's turns through the one named; if the source thread is gone, start fresh with handoff.
    if (start.fork) {
      thread = await this.#request("thread/fork", { threadId: start.fork.session, ...(start.fork.through ? { lastTurnId: start.fork.through } : {}), ...settings, excludeTurns: true }).catch(() => undefined);
    } else if (start.resume) thread = await this.#request("thread/resume", { threadId: start.resume, ...settings, excludeTurns: true }).catch(() => undefined);
    // A thread Codex no longer has starts over; the chat's record keeps what was said.
    if (!thread) {
      thread = await this.#request("thread/start", settings);
      this.#total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      this.#resumeLost = Boolean(start.resume || start.fork);
      this.#goalResumeLost = this.#resumeLost;
    }
    const id = String(thread.thread?.id ?? "");
    if (!id) throw new Error("Codex started no thread.");
    this.#threadId = id;
    this.#appliedPermission = openedPermission;
    if (thread.sandbox && typeof thread.sandbox === "object" && (thread.sandbox as Message).type === "workspaceWrite") {
      this.#workspaceSandbox = thread.sandbox as Message;
    }
    if (typeof thread.model === "string") this.#model = thread.model;
    if (thread.collaborationMode?.mode === "plan") this.#mode = "plan";
    if (typeof thread.reasoningEffort === "string") this.#ownEffort = thread.reasoningEffort;
    if (start.resume && !this.#resumeLost) {
      const existing = await this.#request("thread/goal/get", { threadId: id }).catch(() => undefined);
      this.#goal = parseCodexGoal(existing?.goal);
    }
    this.#sink.session(id);
    return id;
  }

  /** A request once the handshake is done, for a process that only answers requests. */
  async request(method: string, params: Message, timeout?: number): Promise<Message> {
    await this.#ready;
    return this.#request(method, params, undefined, timeout);
  }

  #endTurn(outcome: Parameters<DriverSink["ended"]>[0]): void {
    if (!this.#inTurn) return;
    this.#inTurn = false;
    this.#turnActive = false;
    this.#turnWaitMode = "none";
    this.#sink.ended(outcome);
  }

  #bindTurn(seq: number, id: unknown): void {
    if (typeof id !== "string" || !id) return;
    if (this.#turnSeq !== seq || this.#finishing || id === this.#ended || this.#turn === id) return;
    this.#turn = id;
    this.#sink.mark?.(id);
    const buffered = this.#completedTurns.get(id);
    if (buffered) {
      this.#completedTurns.delete(id);
      this.#handleTurnCompleted(buffered);
    }
  }

  #ignoreTurn(turnId: string): void {
    if (!turnId) return;
    this.#ignoredTurns.add(turnId);
    if (this.#ignoredTurns.size > 64) {
      const oldest = this.#ignoredTurns.values().next().value;
      if (oldest) this.#ignoredTurns.delete(oldest);
    }
  }

  /** Computes minimal approvalPolicy / sandboxPolicy updates for `turn/start` or `thread/settings/update`. */
  #permissionUpdates(turnPermission: ChatPermissionMode): { approvalPolicy?: string; sandboxPolicy?: Message } {
    const prevPerm = codexPermission(this.#appliedPermission);
    const nextPerm = turnPermission !== this.#appliedPermission ? codexPermission(turnPermission) : undefined;
    const approvalPolicy = nextPerm && nextPerm.approvalPolicy !== prevPerm.approvalPolicy ? nextPerm.approvalPolicy : undefined;
    // Only transmit sandboxPolicy when crossing workspace-write <-> danger-full-access so user config.toml
    // [sandbox_workspace_write] settings (such as network_access or writable_roots) stay intact across mode switches.
    // Returning from bypass restores the thread's resolved workspaceWrite policy captured on thread open.
    const sandboxPolicy = nextPerm && nextPerm.sandbox !== prevPerm.sandbox
      ? nextPerm.sandbox === "danger-full-access"
        ? { type: "dangerFullAccess" }
        : (this.#workspaceSandbox ?? { type: "workspaceWrite" })
      : undefined;
    return {
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(sandboxPolicy ? { sandboxPolicy } : {}),
    };
  }

  async #supportsGoals(): Promise<boolean> {
    if (this.#goalsSupported !== undefined) return this.#goalsSupported;
    this.#goalsSupported = await supportsGoals((method, params) => this.#request(method, params));
    return this.#goalsSupported;
  }

  send(message: UserMessage): void {
    this.#stopWanted = false;
    this.#inTurn = true;
    this.#turnWaitMode = "none";
    this.#finishing = false;
    this.#completedTurns.clear();
    this.#clearGoalWait();
    this.#goalStepId = undefined;
    const seq = ++this.#turnSeq;
    this.#retries = 0;
    this.#pendingImages.clear();
    this.#asyncQuestions.clear();
    this.#planText = "";
    void (async () => {
      try {
        const initialThreadId = await this.#ready;
        if (this.#interrupting) await Promise.race([this.#interrupting, sleep(1_500)]);
        if (this.#turnSeq !== seq) return;
        if (this.#stopWanted) return this.#endTurn({ stopped: true });
        let threadId = this.#threadId ?? initialThreadId;
        // `/<skill> …` runs one of its Skills, as `$<skill> …` with the Skill attached does in Codex's own app.
        const rawTrimmed = (message.rawText ?? message.text).trim();
        const trimmed = message.text.trim();
        const rawCommand = /^\/(\S+)\s*([\s\S]*)$/.exec(rawTrimmed);
        const fullCommand = /^\/(\S+)\s*([\s\S]*)$/.exec(trimmed);
        const commandName = rawCommand?.[1]!.toLowerCase();
        let builtIn = commandName && CODEX_BUILT_INS.some((each) => each.name === commandName) ? commandName : undefined;
        let skill: Message | undefined;
        if (commandName === "goal") {
          const nativeGoals = await this.#supportsGoals();
          if (this.#turnSeq !== seq) return;
          if (this.#stopWanted) return this.#endTurn({ stopped: true });
          if (nativeGoals) {
            builtIn = "goal";
          } else {
            skill = (await enabledSkills((method, params) => this.#request(method, params), this.#cwd).catch(() => [])).find((each) => each.name === rawCommand![1]);
            if (this.#turnSeq !== seq) return;
            if (this.#stopWanted) return this.#endTurn({ stopped: true });
            if (!skill) builtIn = "goal";
          }
        }
        if (builtIn === "review" || builtIn === "compact") return await this.#runBuiltIn(threadId, builtIn, (fullCommand?.[2] ?? rawCommand![2]!).trim(), seq);
        if (builtIn === "goal") return await this.#runGoal(threadId, rawCommand![2]!.trim(), message, seq);
        if (rawCommand && !builtIn && !skill) {
          skill = (await enabledSkills((method, params) => this.#request(method, params), this.#cwd).catch(() => [])).find((each) => each.name === rawCommand[1]);
        }
        if (this.#turnSeq !== seq) return;
        if (this.#stopWanted) return this.#endTurn({ stopped: true });
        let handoff = !builtIn && this.#resumeLost ? (this.#start.fallbackHandoff?.() ?? "") : "";
        const initArg = (fullCommand?.[2] ?? rawCommand?.[2] ?? "").trim();
        const baseText = (builtIn === "init" ? `${INIT_PROMPT}${initArg ? `\n\n${initArg}` : ""}` : skill ? `$${trimmed.slice(1)}` : message.text) + attachedNote(message, this.#cwd);
        const buildInput = (extraHandoff: string) => [
          { type: "text", text: baseText + extraHandoff, text_elements: [] },
          ...(skill ? [{ type: "skill", name: skill.name, path: skill.path }] : []),
          ...message.images.map((file) => ({ type: "localImage", path: file })),
        ];
        if (message.permission) this.#permission = message.permission;
        // A model given for a turn stays the thread's from then on.
        const modelChanged = Boolean(message.model && relayModel(message.model) !== this.#model);
        if (message.model) {
          this.#requestedModel = message.model;
          this.#model = relayModel(message.model);
        }
        // Plan mode is Codex's collaboration mode, which stays until changed (or updated when model/effort changes in plan mode).
        const mode = message.plan ? "plan" : "default";
        if (mode !== this.#mode && !this.#model) throw new Error("it didn't say which model the thread uses, which its plan mode needs");
        const turnPermission = this.#permission;
        // Per-turn speed tier: "standard" explicitly overrides a configured fast tier back to standard ("default" in Codex);
        // omitted inherits the thread's own tier without modifying the person's config. If an earlier `/goal` set a
        // thread-level speed via `thread/settings/update`, clear it when a later turn omits `speed` (falling back to
        // per-turn `"default"` if clearing fails so the sticky priority tier never leaks).
        const ownModel = isOwnModel(message.model ?? this.#requestedModel ?? this.#start.model);
        let serviceTierForTurn = !ownModel && message.speed ? (message.speed === "standard" ? "default" : message.speed) : undefined;
        await this.#permissionChain;
        if (this.#turnSeq !== seq) return;
        if (this.#stopWanted) return this.#endTurn({ stopped: true });
        if (!ownModel && !message.speed && this.#speed !== undefined) {
          await this.#request("thread/settings/update", { threadId, serviceTier: null }).then(
            () => {
              this.#speed = undefined;
            },
            () => {
              serviceTierForTurn = "default";
            },
          );
          if (this.#turnSeq !== seq) return;
          if (this.#stopWanted) return this.#endTurn({ stopped: true });
        }
        let started!: Message;
        let recoveredThread = false;
        this.#base = this.#total;
        this.#context = undefined;
        this.#turnActive = true;
        this.#turnWaitMode = "named";
        for (let attempt = 0; ; attempt++) {
          const { approvalPolicy: approvalUpdate, sandboxPolicy: sandboxUpdate } = this.#permissionUpdates(turnPermission);
          const needsCollab = mode !== this.#mode || (mode === "plan" && (modelChanged || message.effort !== this.#effort));
          const collaboration = needsCollab && this.#model ? { collaborationMode: { mode, settings: { model: this.#model, reasoning_effort: message.effort ?? this.#ownEffort ?? null, developer_instructions: null } } } : {};
          const effort = message.effort !== this.#effort ? (message.effort ?? this.#ownEffort) : undefined;
          try {
            started = await this.#request(
              "turn/start",
              {
                threadId,
                input: buildInput(handoff),
                ...(message.model ? { model: relayModel(message.model) } : {}),
                ...(effort ? { effort } : {}),
                ...(serviceTierForTurn ? { serviceTierForTurn } : {}),
                ...(approvalUpdate ? { approvalPolicy: approvalUpdate } : {}),
                ...(sandboxUpdate ? { sandboxPolicy: sandboxUpdate } : {}),
                ...collaboration,
              },
              (reply) => this.#bindTurn(seq, reply.turn?.id),
            );
            break;
          } catch (cause) {
            if (this.#turnSeq !== seq) return;
            if (this.#stopWanted) return this.#endTurn({ stopped: true });
            const why = cause instanceof Error ? cause.message : String(cause);
            if (!recoveredThread && MISSING_THREAD_REJECTION.test(why)) {
              recoveredThread = true;
              const freshId = await this.#recoverThread(turnPermission);
              if (!freshId) throw cause;
              threadId = freshId;
              if (!builtIn && !handoff) handoff = this.#start.fallbackHandoff?.() ?? "";
              if (this.#turnSeq !== seq) return;
              if (this.#stopWanted) return this.#endTurn({ stopped: true });
              continue;
            }
            if (attempt < 2 && TRANSIENT_TURN_REJECTION.test(why)) {
              if (this.#interrupting) await Promise.race([this.#interrupting, sleep(1_000)]);
              await sleep(attempt === 0 ? 150 : 350);
              if (this.#turnSeq !== seq) return;
              if (this.#stopWanted) return this.#endTurn({ stopped: true });
              continue;
            }
            throw cause;
          }
        }
        if (this.#turnSeq !== seq) return;
        if (!builtIn) this.#resumeLost = false;
        this.#mode = mode;
        this.#effort = message.effort;
        this.#appliedPermission = turnPermission;
        // Its turn/started, and even turn/completed, can come in the same read as this answer and be handled first.
        this.#bindTurn(seq, started.turn?.id);
        if (this.#stopWanted) this.stop();
      } catch (cause) {
        if (this.#turnSeq !== seq) return;
        if (this.#stopWanted) return this.#endTurn({ stopped: true });
        const err = cause as Error & { code?: unknown; data?: unknown };
        const why = cause instanceof Error ? cause.message : String(cause);
        this.#endTurn({
          error: `Codex couldn't take the message: ${why}`,
          diagnostics: {
            provider: isOwnModel(message.model ?? this.#requestedModel ?? this.#start.model ?? this.#model) ? "ohmygame" : "codex",
            ...(this.#model ?? message.model ?? this.#start.model ? { model: this.#model ?? message.model ?? this.#start.model } : {}),
            ...(this.#retries ? { retries: this.#retries } : {}),
            ...(err?.code !== undefined ? { code: String(err.code) } : {}),
            detail: why,
          },
        });
        if (!this.#threadId && !this.#process.closing) void this.close();
      }
    })();
  }

  /** Starts a fresh thread when Codex reports the previous thread id is gone. */
  async #recoverThread(permission: ChatPermissionMode): Promise<string | undefined> {
    const { approvalPolicy, sandbox } = codexPermission(permission);
    const recoveryModel = this.#model ?? (this.#start.model ? relayModel(this.#start.model) : undefined);
    const fresh = await this.#request("thread/start", {
      cwd: this.#cwd,
      approvalPolicy,
      sandbox,
      developerInstructions: withInstructions(INSTRUCTIONS, this.#start),
      ...(recoveryModel ? { model: recoveryModel } : {}),
    });
    const freshId = String(fresh.thread?.id ?? "");
    if (!freshId) return undefined;
    this.#threadId = freshId;
    this.#goal = undefined;
    this.#subagentCalls.clear();
    this.#pendingSpawnCalls.length = 0;
    this.#earlySubagentEvents.clear();
    this.#subagentThreads.clear();
    this.#appliedPermission = permission;
    this.#mode = "default";
    this.#effort = undefined;
    this.#speed = undefined;
    this.#resumeLost = true;
    this.#goalResumeLost = true;
    if (fresh.sandbox && typeof fresh.sandbox === "object" && (fresh.sandbox as Message).type === "workspaceWrite") {
      this.#workspaceSandbox = fresh.sandbox as Message;
    }
    if (typeof fresh.model === "string") this.#model = fresh.model;
    this.#ownEffort = typeof fresh.reasoningEffort === "string" ? fresh.reasoningEffort : undefined;
    this.#total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this.#base = this.#total;
    this.#context = undefined;
    this.#sink.session(freshId);
    return freshId;
  }

  /**
   * `/review` and `/compact`: each runs as a turn of the thread, whose id comes with `turn/started` when the answer
   * has none. A review looks at what the person asks for, else the uncommitted changes (in a Git project) or the code.
   */
  async #runBuiltIn(threadId: string, name: "review" | "compact", argument: string, seq: number): Promise<void> {
    this.#base = this.#total;
    this.#context = undefined;
    this.#turnActive = true;
    this.#turn = undefined;
    this.#turnWaitMode = name === "review" ? "named" : "unnamed";
    const target = argument ? { type: "custom", instructions: argument } : existsSync(path.join(this.#cwd, ".git")) ? { type: "uncommittedChanges" } : { type: "custom", instructions: "Review the project's code for bugs and regressions; list what to fix first." };
    const started = name === "review"
      ? await this.#request("review/start", { threadId, target, delivery: "inline" }, (reply) => this.#bindTurn(seq, reply.turn?.id))
      : await this.#request("thread/compact/start", { threadId });
    if (name === "compact") this.#context = undefined;
    this.#mode = "default";
    this.#bindTurn(seq, started.turn?.id);
    if (this.#stopWanted) this.stop();
  }

  /**
   * `/goal`: manages the thread's native Codex goal via `thread/goal/get|set|clear`. Setting or resuming an active
   * goal starts Codex's own multi-turn loop (`turn/started` → `turn/completed` until goal status leaves `"active"`).
   */
  async #runGoal(threadId: string, argument: string, message: UserMessage, seq: number): Promise<void> {
    const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
    const isMissingGoal = (cause: unknown) => {
      const why = errorMessage(cause);
      return NO_GOAL_REJECTION.test(why) || MISSING_THREAD_REJECTION.test(why);
    };
    const goalRequest = async (method: string, params: Message, onRecover?: (freshId: string) => Promise<void>): Promise<Message> => {
      try {
        return await this.#request(method, params);
      } catch (cause) {
        const err = cause as Error & { code?: unknown };
        const why = errorMessage(cause);
        if (err?.code === -32601 || UNSUPPORTED_GOAL_REJECTION.test(why)) {
          throw new Error("This version of Codex does not support /goal. Update Codex CLI to use goals.");
        }
        if (method === "thread/goal/set" && typeof params.objective === "string" && MISSING_THREAD_REJECTION.test(why)) {
          const freshId = await this.#recoverThread(this.#permission);
          if (!freshId) throw cause;
          threadId = freshId;
          if (this.#turnSeq !== seq || this.#stopWanted) return { __stopped: true };
          if (onRecover) await onRecover(freshId);
          if (this.#turnSeq !== seq || this.#stopWanted) return { __stopped: true };
          return await this.#request(method, { ...params, threadId: freshId });
        }
        throw cause;
      }
    };

    const replyAndEnd = (text: string) => {
      if (this.#turnSeq !== seq) return;
      if (this.#stopWanted) return this.#endTurn({ stopped: true });
      this.#sink.text(`goal-${seq}`, text);
      this.#endTurn({});
    };

    if (!argument || /^status$/i.test(argument)) {
      const reply = await goalRequest("thread/goal/get", { threadId }).catch((cause) => {
        if (MISSING_THREAD_REJECTION.test(errorMessage(cause))) return { goal: null };
        throw cause;
      });
      if (this.#turnSeq !== seq) return;
      this.#goal = parseCodexGoal(reply.goal);
      if (!this.#goal && this.#goalResumeLost) {
        return replyAndEnd("Could not resume the previous Codex thread, so any earlier goal status is unavailable. Use `/goal <objective>` to start a new goal.");
      }
      return replyAndEnd(formatGoalSummary(this.#goal));
    }

    if (/^pause$/i.test(argument)) {
      const reply = await goalRequest("thread/goal/set", { threadId, status: "paused", origin: "user" }).catch((cause) => {
        if (isMissingGoal(cause)) return undefined;
        throw cause;
      });
      if (this.#turnSeq !== seq) return;
      this.#goal = parseCodexGoal(reply?.goal);
      return replyAndEnd(reply ? formatGoalSummary(this.#goal, "Paused goal") : "No goal is set on this chat.");
    }

    if (/^clear$/i.test(argument)) {
      const reply = await goalRequest("thread/goal/clear", { threadId, origin: "user" }).catch((cause) => {
        if (MISSING_THREAD_REJECTION.test(errorMessage(cause))) return { cleared: false };
        throw cause;
      });
      if (this.#turnSeq !== seq) return;
      this.#goal = undefined;
      this.#goalResumeLost = false;
      return replyAndEnd(reply.cleared ? "Cleared the chat goal." : "No goal is set on this chat.");
    }

    const resuming = /^resume$/i.test(argument);
    await this.#permissionChain;
    if (this.#turnSeq !== seq) return;
    if (this.#stopWanted) return this.#endTurn({ stopped: true });
    if (message.permission) this.#permission = message.permission;
    const turnPermission = this.#permission;
    const nextModel = message.model ? relayModel(message.model) : undefined;
    const mode = message.plan ? "plan" : "default";
    const ownModel = isOwnModel(message.model ?? this.#requestedModel ?? this.#start.model);
    const applySettings = async (targetThreadId: string): Promise<void> => {
      const effectiveModel = nextModel ?? this.#model;
      const modelChanged = Boolean(nextModel && nextModel !== this.#model);
      if (mode !== this.#mode && !effectiveModel) throw new Error("it didn't say which model the thread uses, which its plan mode needs");
      const needsCollab = mode !== this.#mode || (mode === "plan" && (modelChanged || message.effort !== this.#effort));
      const collaborationMode = needsCollab && effectiveModel
        ? { mode, settings: { model: effectiveModel, reasoning_effort: message.effort ?? this.#ownEffort ?? null, developer_instructions: null } }
        : undefined;
      const effort = message.effort !== this.#effort ? (message.effort ?? this.#ownEffort) : undefined;
      const desiredSpeed = !ownModel && message.speed ? (message.speed === "standard" ? null : message.speed) : undefined;
      const speedChanged = !ownModel && (desiredSpeed !== undefined ? desiredSpeed !== this.#speed : this.#speed !== undefined);
      const serviceTier = desiredSpeed ?? null;
      const permUpdates = this.#permissionUpdates(turnPermission);
      const patch: Message = {
        ...permUpdates,
        ...(modelChanged ? { model: nextModel } : {}),
        ...(effort ? { effort } : {}),
        ...(speedChanged ? { serviceTier } : {}),
        ...(collaborationMode ? { collaborationMode } : {}),
      };
      if (!Object.keys(patch).length) return;
      await this.#request("thread/settings/update", { threadId: targetThreadId, ...patch });
      // Commit applied thread state immediately on RPC success even if stop() fired while awaiting.
      this.#appliedPermission = turnPermission;
      this.#mode = mode;
      this.#effort = message.effort;
      if (speedChanged) this.#speed = typeof serviceTier === "string" ? serviceTier : undefined;
      if (message.model) {
        this.#requestedModel = message.model;
        this.#model = nextModel;
      }
    };
    try {
      await applySettings(threadId);
    } catch (cause) {
      if (this.#turnSeq !== seq) return;
      if (this.#stopWanted) return this.#endTurn({ stopped: true });
      if (!resuming && MISSING_THREAD_REJECTION.test(errorMessage(cause))) {
        if (message.model) {
          this.#requestedModel = message.model;
          this.#model = nextModel;
        }
        const freshId = await this.#recoverThread(turnPermission);
        if (!freshId) throw cause;
        threadId = freshId;
        await applySettings(threadId);
      } else {
        throw cause;
      }
    }
    if (this.#turnSeq !== seq) return;
    if (this.#stopWanted) return this.#endTurn({ stopped: true });

    const objective = resuming ? undefined : fitGoalObjective(argument, attachedNote(message, this.#cwd));
    const prevEnded = this.#ended;
    const prevGoal = this.#goal;
    this.#base = this.#total;
    this.#context = undefined;
    this.#turnActive = true;
    this.#turn = undefined;
    this.#goalStepId = `goal-${seq}`;
    this.#turnWaitMode = "unnamed";
    this.#goalSetting = true;
    let reply: Message;
    try {
      reply = await goalRequest(
        "thread/goal/set",
        {
          threadId,
          ...(objective ? { objective } : {}),
          status: "active",
          origin: "user",
        },
        async (freshId) => {
          await applySettings(freshId);
        },
      );
    } catch (cause) {
      this.#goalStepId = undefined;
      this.#turnWaitMode = "none";
      if (resuming && isMissingGoal(cause)) {
        this.#goal = undefined;
        return replyAndEnd(
          this.#goalResumeLost
            ? "Could not resume the previous Codex thread, so the earlier goal cannot be resumed. Use `/goal <objective>` to start a new goal."
            : "No goal to resume. Use `/goal <objective>` to start one.",
        );
      }
      throw cause;
    } finally {
      this.#goalSetting = false;
    }
    if (this.#turnSeq !== seq) return;
    if (reply.__stopped) return this.#endTurn({ stopped: true });
    if (objective) this.#goalResumeLost = false;
    const goal = parseCodexGoal(reply.goal) ?? (objective ? { objective, status: "active" as const } : undefined);
    // Keep any fresher `thread/goal/updated` notification already handled before this RPC reply settled.
    if (this.#ended === prevEnded && this.#goal === prevGoal) {
      this.#goal = goal;
      if (goal) this.#updateGoalStep(goal);
    }
    if (this.#stopWanted) {
      this.stop();
      if (this.#interrupting) await Promise.race([this.#interrupting, sleep(1_500)]);
      if (!this.#turn && !this.#finishing && this.#ended === prevEnded && this.#turnSeq === seq) {
        this.#finishTurn({ id: "", status: "interrupted" });
      }
      return;
    }
    if (!this.#turn && !this.#finishing && this.#ended === prevEnded) {
      this.#armGoalWait(seq, { id: "", status: "completed" });
    }
  }

  #updateGoalStep(goal: CodexGoal): void {
    if (!this.#goalStepId) return;
    const { title, stepStatus } = GOAL_STATUS[goal.status];
    const detail = [goal.objective, formatGoalUsage(goal)].filter(Boolean).join("\n");
    this.#sink.tool(this.#goalStepId, title, stepStatus, detail);
  }

  #clearGoalWait(): void {
    this.#goalWaitGen++;
    if (this.#goalWaitTimer) {
      clearTimeout(this.#goalWaitTimer);
      this.#goalWaitTimer = undefined;
    }
    this.#goalLastTurn = undefined;
  }

  #finishWaitingGoal(override?: "interrupted" | { error: string }): void {
    const last = this.#goalLastTurn;
    if (!last || this.#turn || this.#finishing) return;
    this.#clearGoalWait();
    if (override === "interrupted") return this.#finishTurn({ ...last, status: "interrupted" });
    if (override) return this.#finishTurn({ ...last, status: "failed", error: { message: override.error } });
    this.#completeTurn(last);
  }

  /**
   * While a goal stays `"active"` after a turn completes, Codex starts the next continuation turn asynchronously.
   * Poll `thread/goal/get` while idle between turns so a dropped terminal notification never leaves the chat stuck
   * in `"working"`, while reporting an error instead of fake success if polling fails or stalls indefinitely.
   */
  #armGoalWait(seq: number, lastTurn: Message): void {
    this.#clearGoalWait();
    const waitGen = this.#goalWaitGen;
    this.#goalLastTurn = lastTurn;
    const startedAt = Date.now();
    let probeErrors = 0;
    const scheduleProbe = () => {
      this.#goalWaitTimer = setTimeout(() => {
        this.#goalWaitTimer = undefined;
        if (this.#goalWaitGen !== waitGen || this.#turnSeq !== seq || !this.#inTurn || this.#turn || this.#finishing || !this.#goalLastTurn) return;
        if (!this.#threadId) return this.#finishWaitingGoal({ error: "Codex lost the thread while waiting for the next goal turn." });
        void this.#request("thread/goal/get", { threadId: this.#threadId })
          .then((reply) => {
            if (this.#goalWaitGen !== waitGen || this.#turnSeq !== seq || !this.#inTurn || this.#turn || this.#finishing || !this.#goalLastTurn) return;
            probeErrors = 0;
            const live = parseCodexGoal(reply.goal);
            if (!live || live.status !== "active") {
              this.#goal = live;
              if (live) this.#updateGoalStep(live);
              return this.#finishWaitingGoal(this.#stopWanted ? "interrupted" : undefined);
            }
            this.#goal = live;
            this.#updateGoalStep(live);
            if (Date.now() - startedAt >= GOAL_WAIT_MAX_IDLE_MS) {
              return this.#finishWaitingGoal({ error: "Codex kept the goal active but did not start the next turn." });
            }
            scheduleProbe();
          })
          .catch((cause) => {
            if (this.#goalWaitGen !== waitGen || this.#turnSeq !== seq || !this.#inTurn || this.#turn || this.#finishing || !this.#goalLastTurn) return;
            probeErrors++;
            if (probeErrors >= GOAL_WAIT_MAX_PROBE_ERRORS) {
              const why = cause instanceof Error ? cause.message : String(cause);
              return this.#finishWaitingGoal({ error: `Codex failed while checking goal status: ${why}` });
            }
            scheduleProbe();
          });
      }, GOAL_WAIT_PROBE_MS);
      this.#goalWaitTimer.unref();
    };
    scheduleProbe();
  }

  /** Adds the person's message to the turn running (`turn/steer`): Codex reads it between its steps. */
  async steer(message: UserMessage, accepted?: () => void): Promise<boolean> {
    const initialTurn = this.#turn;
    if (!initialTurn || this.#stopWanted || this.#finishing) return false;
    const initialThreadId = await this.#ready.catch(() => "");
    const threadId = this.#threadId ?? initialThreadId;
    if (!threadId || this.#stopWanted || this.#finishing) return false;
    const input = [{ type: "text", text: message.text + attachedNote(message, this.#cwd), text_elements: [] }, ...message.images.map((file) => ({ type: "localImage", path: file }))];
    const trySteer = async (targetTurn: string): Promise<boolean> => {
      const steered = await this.#request("turn/steer", { threadId, expectedTurnId: targetTurn, input }, (reply) => {
        if (reply.turnId === targetTurn && this.#turn === targetTurn && !this.#finishing && !this.#stopWanted) accepted?.();
      });
      return steered.turnId === targetTurn;
    };
    try {
      return await trySteer(initialTurn);
    } catch {
      // If Codex transitioned to a newer active turn while steering, replay once against it; otherwise fall back to queue.
      const activeTurn = this.#turn;
      if (activeTurn && activeTurn !== initialTurn && !this.#finishing && !this.#stopWanted) {
        try {
          return await trySteer(activeTurn);
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  setPermission(mode: ChatPermissionMode): void {
    this.#permission = mode;
    const syncSeq = ++this.#permissionSyncSeq;
    if (this.#goal?.status === "active" && this.#threadId) {
      const threadId = this.#threadId;
      const { approvalPolicy, sandbox } = codexPermission(mode);
      const sandboxPolicy = sandbox === "danger-full-access"
        ? { type: "dangerFullAccess" }
        : (this.#workspaceSandbox ?? { type: "workspaceWrite" });
      this.#permissionChain = this.#permissionChain
        .then(async () => {
          if (this.#threadId !== threadId || this.#permissionSyncSeq !== syncSeq) return;
          await this.#request("thread/settings/update", { threadId, approvalPolicy, sandboxPolicy });
          if (this.#threadId === threadId) this.#appliedPermission = mode;
        })
        .catch(() => {});
    }
  }

  stop(): void {
    this.#stopWanted = true;
    const seq = this.#turnSeq;
    const turnId = this.#turn;
    if (turnId) this.#ignoreTurn(turnId);
    const pauseGoal = this.#goal?.status === "active";
    const waitingBetweenGoalTurns = Boolean(this.#goalLastTurn && !turnId);
    if (!turnId && !pauseGoal) {
      this.#finishWaitingGoal("interrupted");
      return;
    }
    const pending = this.#ready
      .then(async (initialThreadId) => {
        const threadId = this.#threadId ?? initialThreadId;
        if (!threadId) return;
        const [pauseResult] = await Promise.allSettled([
          pauseGoal ? this.#request("thread/goal/set", { threadId, status: "paused", origin: "user" }) : Promise.resolve(undefined),
          ...(turnId ? [this.#request("turn/interrupt", { threadId, turnId })] : []),
        ]);
        if (pauseGoal && this.#turnSeq === seq) {
          if (pauseResult.status === "fulfilled") {
            const paused = parseCodexGoal(pauseResult.value?.goal) ?? (this.#goal ? { ...this.#goal, status: "paused" as const } : undefined);
            if (paused) {
              this.#goal = paused;
              this.#updateGoalStep(paused);
            }
          } else if (this.#goalStepId) {
            const why = pauseResult.reason instanceof Error ? pauseResult.reason.message : String(pauseResult.reason);
            this.#sink.tool(this.#goalStepId, "Failed to pause goal", "failed", why);
          }
        }
      })
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.#interrupting === pending) this.#interrupting = undefined;
        if (waitingBetweenGoalTurns && this.#turnSeq === seq) {
          const extra = this.#interrupting;
          if (extra && extra !== pending) {
            void Promise.race([extra, sleep(1_500)])
              .then(() => {
                if (this.#turnSeq === seq) this.#finishWaitingGoal("interrupted");
              })
              .catch(() => {});
          } else {
            this.#finishWaitingGoal("interrupted");
          }
        }
      });
    pending.catch(() => {});
    this.#interrupting = pending;
  }

  pendingUsage(): ChatUsage | undefined {
    if (!this.#turnActive || !this.#base || !this.#total) return undefined;
    const spentNow = minus(this.#total, this.#base);
    if (!hasSpend(spentNow)) return undefined;
    return this.#context ? { ...spentNow, context: this.#context } : spentNow;
  }

  close(): Promise<void> {
    this.#clearGoalWait();
    return this.#process.close();
  }

  #notify(method: string, params?: Message): void {
    this.#process.write({ method, ...(params ? { params } : {}) });
  }

  #request(method: string, params: Message, onReply?: (result: Message) => void, timeout?: number): Promise<Message> {
    const id = ++this.#next;
    return this.#process.request(id, { id, method, params }, method, timeout, onReply);
  }

  #handle(message: Message): void {
    // A response to one of ours.
    if (message.id !== undefined && message.method === undefined) {
      const err = message.error
        ? Object.assign(new Error(String(message.error.message ?? "Codex refused")), {
            ...(message.error.code !== undefined ? { code: message.error.code } : {}),
            ...(message.error.data !== undefined ? { data: message.error.data } : {}),
          })
        : undefined;
      this.#process.settle(message.id, err, message.result);
      return;
    }
    // A request from Codex: it waits for our answer.
    if (message.id !== undefined) return void this.#answer(message).catch(() => {});
    const params: Message = message.params ?? {};
    if (message.method === "account/rateLimits/updated") return this.#sink.limits?.(codexLimits(params));
    // Server-request cleanup must run before foreign-thread filtering because `#answer` tracks child-thread approvals too.
    if (message.method === "serverRequest/resolved") {
      if (params.requestId !== undefined && params.requestId !== null) {
        this.#pendingServerRequests.delete(serverRequestKey(params.requestId));
      }
      return;
    }
    // Isolate subagent/child thread notifications so they never corrupt the main thread's text, usage, plan, mark, or turn lifecycle;
    // when a child thread belongs to an active tracked helper, relay only its inner tool steps as ephemeral helper progress.
    if (typeof params.threadId === "string" && this.#threadId && params.threadId !== this.#threadId) {
      if (this.#inTurn && (message.method === "item/started" || message.method === "item/completed")) {
        this.#handleChildThreadItem(params.threadId, params.item ?? {}, message.method === "item/completed");
      }
      return;
    }
    switch (message.method) {
      case "item/agentMessage/delta": {
        if (!this.#inTurn) return;
        if (typeof params.turnId === "string" && params.turnId && (this.#ignoredTurns.has(params.turnId) || params.turnId === this.#ended || (this.#turn && params.turnId !== this.#turn))) return;
        const asyncEntry = this.#asyncQuestions.get(params.itemId);
        if (asyncEntry && asyncEntry.state !== "fallback") {
          asyncEntry.text += String(params.delta ?? "");
          return;
        }
        this.#streamed.add(params.itemId);
        this.#sink.text(params.itemId, String(params.delta ?? ""));
        return;
      }
      case "item/plan/delta":
        if (!this.#inTurn) return;
        if (typeof params.turnId === "string" && params.turnId && (this.#ignoredTurns.has(params.turnId) || params.turnId === this.#ended || (this.#turn && params.turnId !== this.#turn))) return;
        if (typeof params.delta === "string") this.#planText += params.delta;
        return;
      case "item/started":
      case "item/completed":
        if (!this.#inTurn) return;
        if (typeof params.turnId === "string" && params.turnId && (this.#ignoredTurns.has(params.turnId) || params.turnId === this.#ended || (this.#turn && params.turnId !== this.#turn))) return;
        return this.#item(params.item ?? {}, message.method === "item/completed", typeof params.turnId === "string" ? params.turnId : undefined);
      case "turn/started": {
        const turnId = typeof params.turn?.id === "string" ? params.turn.id : undefined;
        if (this.#stopWanted && turnId && this.#threadId) {
          if (this.#inTurn && this.#turnWaitMode === "unnamed" && !this.#turn && !this.#ignoredTurns.has(turnId)) {
            // Stopping `/compact` before its turn started, or stopping a goal as a continuation started:
            // bind this turn so we wait for its `turn/completed` instead of hanging or leaking it into the next turn.
            this.#clearGoalWait();
            this.#turn = turnId;
          } else if (!(this.#inTurn && this.#turnWaitMode === "named" && !this.#turn) && turnId !== this.#turn) {
            this.#ignoreTurn(turnId);
          }
          const interrupt = this.#request("turn/interrupt", { threadId: this.#threadId, turnId }).then(
            () => {},
            () => {},
          );
          const prev = this.#interrupting;
          const chained = prev ? Promise.allSettled([prev, interrupt]).then(() => {}) : interrupt;
          this.#interrupting = chained;
          void chained.finally(() => {
            if (this.#interrupting === chained) this.#interrupting = undefined;
          });
          return;
        }
        if (!this.#inTurn || this.#turnWaitMode !== "unnamed") {
          if (turnId && !(this.#inTurn && this.#turnWaitMode === "named" && !this.#turn) && turnId !== this.#turn) this.#ignoreTurn(turnId);
          return;
        }
        if (turnId && this.#ignoredTurns.has(turnId)) return;
        this.#clearGoalWait();
        // A turn the answer didn't name (compaction or goal continuation).
        if (!this.#turn && turnId) {
          this.#turn = turnId;
          this.#sink.mark?.(turnId);
        }
        return;
      }
      case "thread/goal/updated": {
        if (typeof params.goal?.threadId === "string" && this.#threadId && params.goal.threadId !== this.#threadId) return;
        const goal = parseCodexGoal(params.goal);
        if (!goal) return;
        if (this.#stopWanted && goal.status === "active") return;
        if (this.#goal?.updatedAt && goal.updatedAt && goal.updatedAt < this.#goal.updatedAt) return;
        if (goal.status === "paused" && !this.#stopWanted) {
          if (this.#goalSetting) return;
          if (this.#goal?.status === "active" && goal.objective !== this.#goal.objective) return;
          // A delayed pause notification from a prior stop can arrive while a new or resumed goal is active
          // (either before or during its turn); verify live status via `thread/goal/get` before mutating `#goal`.
          if (this.#goal?.status === "active" && this.#inTurn && this.#threadId) {
            const seq = this.#turnSeq;
            const waitGen = this.#goalWaitGen;
            const hadTurn = Boolean(this.#turn);
            void this.#request("thread/goal/get", { threadId: this.#threadId })
              .then((reply) => {
                if (this.#turnSeq !== seq || !this.#inTurn || this.#finishing) return;
                if (!hadTurn && this.#goalWaitGen !== waitGen) return;
                const live = parseCodexGoal(reply.goal);
                if (live?.status === "active") {
                  this.#goal = live;
                  return;
                }
                this.#goal = live;
                if (live) this.#updateGoalStep(live);
                if (!this.#turn && this.#goalLastTurn) {
                  this.#finishWaitingGoal(this.#stopWanted ? "interrupted" : undefined);
                }
              })
              .catch(() => {});
            return;
          }
        }
        this.#goal = goal;
        if (this.#turn || this.#goalStepId || this.#goalLastTurn) {
          this.#goalStepId ??= `goal-${this.#turnSeq}`;
          this.#updateGoalStep(goal);
        }
        if (goal.status !== "active") this.#finishWaitingGoal(this.#stopWanted ? "interrupted" : undefined);
        return;
      }
      case "thread/goal/cleared": {
        this.#goal = undefined;
        if (this.#goalStepId) this.#sink.tool(this.#goalStepId, "Goal cleared", "done");
        this.#finishWaitingGoal(this.#stopWanted ? "interrupted" : undefined);
        return;
      }
      case "turn/plan/updated":
        return this.#sink.todos?.(`todos-${params.turnId}`, todoList(params.plan, "step"));
      // A request to the model failed and Codex tries again by itself, minutes apart when the model is at capacity
      // ("Reconnecting... 1/5", the provider's words in additionalDetails). One that won't be tried again ends the
      // turn, which turn/completed says.
      case "error": {
        if (params.willRetry !== true || !params.turnId) return;
        this.#retries++;
        const error: Message = params.error ?? {};
        const details = typeof error.additionalDetails === "string" && error.additionalDetails ? `: ${error.additionalDetails}` : "";
        return this.#sink.retrying?.(`retry-${params.turnId}`, `${String(error.message ?? "Retrying")}${details}`);
      }
      case "thread/tokenUsage/updated": {
        const total = codexUsage(params.tokenUsage?.total);
        const last = codexUsage(params.tokenUsage?.last);
        if (!total) return;
        const advanceIdle = () => {
          if (!this.#total || totalTokens(total) >= totalTokens(this.#total)) this.#total = total;
        };
        const turnId = typeof params.turnId === "string" && params.turnId ? params.turnId : undefined;
        // Ignore delayed notifications from a prior/ignored turn while another turn is active; `stop()` marks the
        // current `#turn` ignored for text/item deltas, so `turnId === this.#turn` still belongs to the active turn.
        const staleTurn = Boolean(turnId && turnId !== this.#turn && (this.#turn || this.#ignoredTurns.has(turnId) || turnId === this.#ended));
        if (staleTurn) {
          if (!this.#turnActive) advanceIdle();
          return;
        }
        // Before `turn/start` binds `#turn` (or while idle), treat token updates as session baseline rather than
        // attributing a delayed resumed-thread snapshot to the new turn.
        if (!this.#turnActive || (this.#turnWaitMode === "named" && !this.#turn)) {
          advanceIdle();
          if (this.#turnActive) this.#base = this.#total;
          return;
        }
        // A resumed thread whose total wasn't reported before this turn: the turn started at its first request.
        if (!this.#base && last) this.#base = minus(total, last);
        this.#total = total;
        const window = params.tokenUsage?.modelContextWindow;
        const request = params.tokenUsage?.last;
        if (typeof window === "number" && window > 0 && typeof request?.inputTokens === "number") this.#context = { used: request.inputTokens + (typeof request.outputTokens === "number" ? request.outputTokens : 0), window };
        return;
      }
      case "turn/completed": {
        if (!this.#inTurn || this.#turnWaitMode === "none") return;
        const turn: Message = params.turn ?? {};
        if (typeof turn.id === "string" && turn.id && turn.id !== this.#turn) {
          if (this.#turnWaitMode === "named" && !this.#turn && !this.#ignoredTurns.has(turn.id) && turn.id !== this.#ended) {
            this.#completedTurns.set(turn.id, turn);
          }
          return;
        }
        this.#handleTurnCompleted(turn);
        return;
      }
    }
  }

  #handleTurnCompleted(turn: Message): void {
    if (this.#finishing) return;
    if (turn.status === "completed" && this.#goal?.status === "active" && !this.#stopWanted) {
      this.#flushAsyncQuestions();
      this.#turn = undefined;
      this.#turnWaitMode = "unnamed";
      this.#ended = turn.id;
      this.#streamed.clear();
      this.#armGoalWait(this.#turnSeq, turn);
      return;
    }
    this.#completeTurn(turn);
  }

  #completeTurn(turn: Message): void {
    if (this.#finishing || !this.#inTurn) return;
    this.#finishing = true;
    const seq = this.#turnSeq;
    const deliveries =
      turn.status === "completed"
        ? [...this.#asyncQuestions.values()].map((entry) => entry.delivery).filter((delivery): delivery is Promise<void> => Boolean(delivery))
        : [];
    const waitForStop = this.#stopWanted && this.#interrupting ? [Promise.race([this.#interrupting, sleep(1_500)])] : [];
    if (deliveries.length || this.#pendingImages.size || waitForStop.length) {
      void Promise.allSettled([...deliveries, ...this.#pendingImages.values(), ...waitForStop])
        .then(() => {
          if (this.#turnSeq === seq) this.#finishTurn(turn);
        })
        .catch(() => {});
      return;
    }
    this.#finishTurn(turn);
  }

  #flushAsyncQuestions(): void {
    // Open async questions close with the turn; leave their message text readable in the chat.
    for (const [id, entry] of this.#asyncQuestions) {
      if (entry.state === "answered" || entry.state === "fallback") continue;
      entry.state = "fallback";
      const fallback = entry.text || (typeof entry.item.text === "string" ? entry.item.text : "");
      if (fallback.trim()) this.#sink.text(id, fallback);
    }
    this.#asyncQuestions.clear();
  }

  #finishTurn(turn: Message): void {
    this.#clearGoalWait();
    this.#flushAsyncQuestions();
    this.#pendingImages.clear();
    this.#completedTurns.clear();
    this.#goalStepId = undefined;
    this.#subagentCalls.clear();
    this.#pendingSpawnCalls.length = 0;
    this.#earlySubagentEvents.clear();
    this.#subagentThreads.clear();
    this.#turn = undefined;
    this.#ended = turn.id;
    this.#finishing = false;
    this.#streamed.clear();
    const spentNow = this.#base && this.#total ? minus(this.#total, this.#base) : undefined;
    const usage = spentNow && this.#context ? { ...spentNow, context: this.#context } : spentNow;
    this.#base = undefined;
    this.#turnActive = false;
    const spent = usage && (usage.input || usage.output || usage.cacheRead || usage.cacheWrite) ? { usage } : {};
    if (turn.status === "interrupted") return this.#endTurn({ stopped: true, ...spent });
    if (turn.status === "failed") {
      const own = isOwnModel(this.#requestedModel ?? this.#start.model ?? this.#model);
      const diagnostics = codexTurnDiagnostics(
        turn.error as Message | undefined,
        own ? "ohmygame" : "codex",
        this.#model ?? this.#start.model,
        this.#retries,
      );
      const message = String(turn.error?.message ?? "Codex couldn't finish.");
      const signedOut = !own && (diagnostics?.status === 401 || diagnostics?.code === "unauthorized" || /\b401\b|unauthorized|not logged in|please log in|authentication/i.test(message));
      return this.#endTurn({ error: message, ...(signedOut ? { signedOut: true } : {}), diagnostics, ...spent });
    }
    return this.#endTurn(spent);
  }

  /**
   * Async questions arrive as an `agentMessage` with `delivery: "async"` and `questions` (`AsyncUserInputQuestion[]`).
   * Answering steers the active turn via `turn/steer`; skipping or turn completion leaves the message text readable.
   */
  #showAsyncQuestion(item: Message, completed: boolean): boolean {
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) return false;
    const existing = this.#asyncQuestions.get(id);
    if (existing?.state === "fallback") {
      if (completed && typeof item.text === "string" && item.text && !this.#streamed.has(id)) {
        this.#sink.text(id, item.text);
      }
      return true;
    }
    if (existing && existing.state !== "pending") {
      existing.item = item;
      if (completed && typeof item.text === "string" && item.text) existing.text = item.text;
      return true;
    }
    if (!existing && item.delivery !== "async") return false;
    const questions = item.questions ? codexAsyncQuestions(item.questions) : undefined;
    if (!questions) {
      // Hold `delivery: "async"` items until `item/completed` in case `questions` only arrive on completion.
      if (!completed) {
        if (existing) {
          existing.item = item;
          if (typeof item.text === "string" && item.text) existing.text = item.text;
        } else {
          this.#asyncQuestions.set(id, { item, text: typeof item.text === "string" ? item.text : "", state: "pending" });
        }
        return true;
      }
      if (existing) {
        this.#asyncQuestions.delete(id);
        const text = (typeof item.text === "string" && item.text) || existing.text;
        if (text) this.#sink.text(id, text);
        return true;
      }
      return false;
    }
    const seq = this.#turnSeq;
    const entry = existing ?? { item, text: "", state: "pending" as const };
    entry.item = item;
    if (typeof item.text === "string" && item.text) entry.text = item.text;
    entry.state = "open";
    this.#asyncQuestions.set(id, entry);
    const showFallback = () => {
      if (entry.state === "answered" || entry.state === "fallback" || this.#turnSeq !== seq) return;
      entry.state = "fallback";
      const fallback = entry.text || (typeof entry.item.text === "string" ? entry.item.text : "");
      if (fallback.trim()) {
        this.#streamed.add(id);
        this.#sink.text(id, fallback);
      }
    };
    void this.#sink.questions(questions, { async: true }).then(
      (answers) => {
        if (!answers || this.#turnSeq !== seq) {
          showFallback();
          return;
        }
        const expectedTurnId = this.#turn;
        const threadId = this.#threadId;
        if (!expectedTurnId || !threadId || this.#finishing || this.#stopWanted) {
          showFallback();
          return;
        }
        const payload = JSON.stringify(
          questions.flatMap((question) => {
            const picked = answers[question.id];
            return picked?.length ? [{ question: question.question, answer: picked.join(", ") }] : [];
          }),
        );
        const delivery = this.#request("turn/steer", {
          threadId,
          expectedTurnId,
          input: [{ type: "text", text: payload, text_elements: [] }],
        }).then(
          (response) => {
            if (response.turnId === expectedTurnId) entry.state = "answered";
            else showFallback();
          },
          () => showFallback(),
        );
        entry.delivery = delivery;
      },
      () => showFallback(),
    );
    return true;
  }

  /** Imports a built-in `imageGeneration` item into `.ohmygame/media/codex/` and attaches it as a tool step. */
  #imageGeneration(item: Message, completed: boolean): void {
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) return;
    const step: ChatStep = { action: "other", name: "codex_image" };
    if (!completed || item.status === "inProgress") {
      this.#sink.tool(id, "Generated an image", "running", undefined, step);
      return;
    }
    if (this.#pendingImages.has(id)) return;
    this.#sink.tool(id, "Generated an image", "running", undefined, step);
    const seq = this.#turnSeq;
    const threadId = this.#threadId ?? "";
    const planMode = this.#mode === "plan";
    const saving = (async () => {
      try {
        if (planMode) throw new Error("Cannot save generated images during a planning turn.");
        if (item.status !== "completed" || item.failure) {
          const reason = typeof item.failure === "string" ? item.failure : typeof item.failure?.message === "string" ? item.failure.message : `status: ${String(item.status ?? "failed")}`;
          throw new Error(`Codex image generation failed (${reason}).`);
        }
        const bytes = await readCodexPicture(item, threadId);
        const saved = await saveCodexPicture(this.#cwd, bytes);
        if (this.#turnSeq !== seq || this.#stopWanted) return;
        const rel = relativePath(this.#cwd, saved.file);
        const prompt = typeof item.revisedPrompt === "string" && item.revisedPrompt.trim() ? item.revisedPrompt.trim() : undefined;
        const detail = [prompt, rel].filter(Boolean).join("\n");
        this.#sink.tool(id, "Generated an image", "done", detail, { ...step, target: rel });
      } catch (cause) {
        if (this.#turnSeq !== seq || this.#stopWanted) return;
        this.#sink.tool(id, "Generated an image", "failed", cause instanceof Error ? cause.message : String(cause), step);
      }
    })();
    this.#pendingImages.set(id, saving);
  }

  #item(item: Message, completed: boolean, turnId?: string): void {
    const status = (value: unknown): "running" | "done" | "failed" =>
      !completed || value === "inProgress" ? "running" : value === "completed" ? "done" : "failed";
    switch (item.type) {
      case "agentMessage":
        if (this.#showAsyncQuestion(item, completed)) return;
        if (completed && item.text && !this.#streamed.has(item.id)) this.#sink.text(item.id, String(item.text));
        return;
      case "imageGeneration":
        return this.#imageGeneration(item, completed);
      case "imageView": {
        const rawPath = typeof item.path === "string" ? item.path : undefined;
        const shown = rawPath ? (path.isAbsolute(rawPath) ? shownPath(this.#cwd, rawPath) || "." : rawPath) : undefined;
        const step: ChatStep = shown ? { action: "read", target: shown } : { action: "read" };
        // Codex's `imageView` item carries no `status` field (only `id` and `path`); fall back to completion state.
        const viewStatus = item.status == null ? (completed ? "done" : "running") : status(item.status);
        return this.#sink.tool(item.id, shown ? `Read ${shown}` : "Read an image", viewStatus, undefined, step);
      }
      // What a review found.
      case "exitedReviewMode":
        if (completed && typeof item.review === "string" && item.review.trim()) this.#sink.text(item.id, item.review);
        return;
      case "contextCompaction":
        if (completed) this.#context = undefined;
        return this.#sink.tool(item.id, COMPACTION_TITLE, completed ? "done" : "running", undefined, COMPACTION_STEP);
      // The plan it proposes in plan mode.
      case "plan": {
        const text = typeof item.text === "string" && item.text.trim() ? item.text : this.#planText.trim();
        if (completed && text) this.#sink.plan?.(item.id, text);
        return;
      }
      case "commandExecution": {
        const done = status(item.status);
        const failedExit = done === "done" && typeof item.exitCode === "number" && item.exitCode !== 0;
        const output = completed ? String(item.aggregatedOutput ?? "").trim() : "";
        return this.#sink.tool(item.id, `Ran ${command(item.command)}`, failedExit ? "failed" : done, output || undefined, commandStep(item.command, item.commandActions, this.#cwd));
      }
      case "fileChange": {
        const change = codexFileChange(item, this.#cwd, completed);
        return this.#sink.tool(item.id, change.title, change.status, change.detail, change.step);
      }
      case "mcpToolCall": {
        const mcp = codexMcpCall(item);
        return this.#sink.tool(item.id, mcp.title, status(item.status), mcpResult(item) || undefined, mcp.step);
      }
      case "webSearch":
        return this.#sink.tool(item.id, `Searched the web${item.query ? ` for ${command(item.query)}` : ""}`, completed ? "done" : "running", undefined, item.query ? { action: "web_search", target: String(item.query).slice(0, 300) } : { action: "web_search" });
      case "subAgentActivity":
        return this.#applySubagentActivity(item, turnId);
      case "collabAgentToolCall": {
        const states = item.agentsStates && typeof item.agentsStates === "object" ? (item.agentsStates as Record<string, Message>) : undefined;
        const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter((each): each is string => typeof each === "string" && each.length > 0) : [];
        if (item.tool === "wait") {
          // Propagate helper states reported by `wait` onto their tracked helper steps without creating a separate wait row.
          if (!states) return;
          for (const [tid, entry] of Object.entries(states)) {
            const tracked = this.#subagentThreads.get(tid);
            if (!tracked) continue;
            const rawState = String(entry?.status ?? "");
            const mapped = codexSubagentState(rawState);
            const msg = typeof entry?.message === "string" && entry.message.trim() ? entry.message.trim() : undefined;
            if (msg) tracked.detail = msg;
            if (mapped.status !== "running") {
              if (!completed) continue;
              if (tracked.settled === "failed" && mapped.status === "done") continue;
              tracked.settled = mapped.status;
              const finishedStep = this.#finalizeHelperStep(tracked, mapped.outcome);
              this.#sink.helperProgress?.(tracked.toolId, null);
              this.#sink.tool(tracked.toolId, tracked.title, mapped.status, tracked.detail, finishedStep);
            } else if (!tracked.settled) {
              this.#emitHelperProgress(tracked, rawState === "pendingInit" ? "starting" : "running");
            }
          }
          return;
        }
        if (item.tool === "closeAgent") {
          if (!completed) return;
          const callStatus = status(item.status);
          for (const tid of receivers) {
            const tracked = this.#subagentThreads.get(tid);
            if (!tracked || tracked.settled) continue;
            const entry = states?.[tid];
            const msg = typeof entry?.message === "string" && entry.message.trim() ? entry.message.trim() : undefined;
            if (msg) tracked.detail = msg;
            const mapped = entry?.status ? codexSubagentState(String(entry.status)) : undefined;
            // Closing a still-running (or unreported-state) subagent interrupts it rather than manufacturing confirmed completion.
            const finalStatus: "done" | "failed" =
              mapped && mapped.status !== "running" ? mapped.status : "failed";
            const finalOutcome: ChatHelperMeta["outcome"] =
              mapped && mapped.status !== "running" ? mapped.outcome : callStatus === "failed" ? "failed" : "interrupted";
            tracked.settled = finalStatus;
            const finishedStep = this.#finalizeHelperStep(tracked, finalOutcome);
            this.#sink.helperProgress?.(tracked.toolId, null);
            this.#sink.tool(tracked.toolId, tracked.title, finalStatus, tracked.detail, finishedStep);
          }
          return;
        }
        if (item.tool === "sendInput" || item.tool === "resumeAgent") {
          const prompt = typeof item.prompt === "string" ? item.prompt.replace(/\s+/g, " ").trim().slice(0, 300) : undefined;
          const callStatus = status(item.status);
          const callId = typeof item.id === "string" ? item.id : "";
          for (let idx = 0; idx < receivers.length; idx++) {
            const tid = receivers[idx]!;
            let tracked = this.#subagentThreads.get(tid);
            if (!tracked || tracked.settled) {
              // Reusing a child thread (from an earlier turn or an already-settled task in this turn) starts a fresh assignment.
              const prevRole = tracked?.step.helper?.role;
              const toolId =
                idx === 0 && callId && !this.#subagentCalls.has(callId)
                  ? callId
                  : `subagent-${turnId ?? this.#turn ?? this.#turnSeq}-${tid}-${++this.#subagentSeq}`;
              const title = prompt ? `Asked a helper: ${prompt}` : "Asked a helper";
              const step: ChatStep = { action: "helper", ...(prompt ? { target: prompt } : {}), helper: { mode: "tracked", ...(prevRole ? { role: prevRole } : {}) } };
              tracked = { toolId, title, step, steps: 0, recent: [], activeItems: new Map() };
              this.#subagentThreads.set(tid, tracked);
              if (callStatus === "failed") {
                tracked.settled = "failed";
                this.#sink.tool(toolId, title, "failed", undefined, this.#finalizeHelperStep(tracked, "failed"));
                continue;
              }
              this.#sink.tool(toolId, title, "running", undefined, step);
            }
            if (!tracked.settled) {
              if (callStatus === "failed") {
                tracked.settled = "failed";
                this.#sink.helperProgress?.(tracked.toolId, null);
                this.#sink.tool(tracked.toolId, tracked.title, "failed", tracked.detail, this.#finalizeHelperStep(tracked, "failed"));
              } else {
                this.#emitHelperProgress(tracked, "running", prompt);
              }
            }
          }
          return;
        }
        if (item.tool !== "spawnAgent") return;
        const callId = typeof item.id === "string" ? item.id : "";
        const byCall = callId ? this.#subagentCalls.get(callId) : undefined;
        const prompt = typeof item.prompt === "string" ? item.prompt.replace(/\s+/g, " ").trim().slice(0, 300) : undefined;
        const callStatus = status(item.status);
        if (!receivers.length) {
          if (!byCall && turnId && this.#turn && turnId !== this.#turn) return;
          const toolId = byCall?.toolId ?? callId;
          if (!toolId) return;
          const title = byCall?.title ?? (prompt ? `Asked a helper: ${prompt}` : "Asked a helper");
          const step: ChatStep = byCall?.step ?? { action: "helper", ...(prompt ? { target: prompt } : {}), helper: { mode: "tracked" } };
          if (!byCall && callId) {
            this.#subagentCalls.set(callId, { toolId, title, step, receivers: [] });
            this.#pendingSpawnCalls.push(callId);
          }
          const stepStatus: "running" | "failed" = callStatus === "failed" ? "failed" : "running";
          if (stepStatus === "failed") {
            const idx = this.#pendingSpawnCalls.indexOf(callId);
            if (idx !== -1) this.#pendingSpawnCalls.splice(idx, 1);
            this.#sink.helperProgress?.(toolId, null);
            return this.#sink.tool(toolId, title, "failed", undefined, { ...step, helper: { ...(step.helper ?? { mode: "tracked" }), mode: "tracked", outcome: "failed", finishedAt: new Date().toISOString() } });
          }
          this.#sink.tool(toolId, title, "running", undefined, step);
          this.#sink.helperProgress?.(toolId, { state: "starting", lastActivityAt: new Date().toISOString() });
          return;
        }
        // Remove this call from pending unbound spawns now that receiver thread IDs have arrived.
        if (callId) {
          const pendingIdx = this.#pendingSpawnCalls.indexOf(callId);
          if (pendingIdx !== -1) this.#pendingSpawnCalls.splice(pendingIdx, 1);
        }
        for (let idx = 0; idx < receivers.length; idx++) {
          const tid = receivers[idx]!;
          const byThread = this.#subagentThreads.get(tid);
          if (!byThread && !byCall && turnId && this.#turn && turnId !== this.#turn) continue;
          const fallbackId = idx === 0 && callId ? callId : callId ? `${callId}:${tid}` : `subagent-${turnId ?? this.#turn ?? this.#turnSeq}-${tid}`;
          const toolId = byThread?.toolId ?? (idx === 0 ? byCall?.toolId : undefined) ?? fallbackId;
          if (!toolId) continue;
          const baseTitle = byThread?.title ?? (idx === 0 ? byCall?.title : undefined) ?? (prompt ? `Asked a helper: ${prompt}` : "Asked a helper");
          const baseStep: ChatStep = byThread?.step ?? (idx === 0 ? byCall?.step : undefined) ?? { action: "helper", ...(prompt ? { target: prompt } : {}), helper: { mode: "tracked" } };
          if (idx === 0 && callId) this.#subagentCalls.set(callId, { toolId, title: baseTitle, step: baseStep, receivers });
          const tracked: { toolId: string; title: string; step: ChatStep; settled?: "done" | "failed"; detail?: string; steps: number; recent: ChatHelperStep[]; activeItems: Map<string, ChatHelperStep> } =
            byThread ?? { toolId, title: baseTitle, step: baseStep, steps: 0, recent: [], activeItems: new Map() };
          this.#subagentThreads.set(tid, tracked);
          const entry = states?.[tid];
          const msg = typeof entry?.message === "string" && entry.message.trim() ? entry.message.trim() : undefined;
          if (msg) tracked.detail = msg;
          const mapped = entry?.status ? codexSubagentState(String(entry.status)) : { status: "running" as const, outcome: undefined };
          const stepStatus: "running" | "done" | "failed" = callStatus === "failed" ? "failed" : mapped.status;
          if (tracked.settled === "failed" && stepStatus === "done") continue;
          if (stepStatus === "running" && tracked.settled) continue;
          if (stepStatus !== "running") {
            tracked.settled = stepStatus;
            const finishedStep = this.#finalizeHelperStep(tracked, callStatus === "failed" ? "failed" : mapped.outcome);
            this.#sink.helperProgress?.(toolId, null);
            this.#sink.tool(toolId, tracked.title, stepStatus, tracked.detail, finishedStep);
          } else {
            this.#sink.tool(toolId, tracked.title, "running", tracked.detail, tracked.step);
            this.#emitHelperProgress(tracked, String(entry?.status ?? "") === "pendingInit" ? "starting" : "running");
          }
          const buffered = this.#earlySubagentEvents.get(tid);
          if (buffered) {
            this.#earlySubagentEvents.delete(tid);
            for (const early of buffered) this.#applySubagentActivity(early.item, early.turnId);
          }
        }
        return;
      }
    }
  }

  #applySubagentActivity(item: Message, turnId?: string): void {
    const agentThreadId = typeof item.agentThreadId === "string" && item.agentThreadId ? item.agentThreadId : undefined;
    let tracked = agentThreadId ? this.#subagentThreads.get(agentThreadId) : undefined;
    // When multiple parallel `spawnAgent` calls are awaiting their `receiverThreadIds`, buffer early `subAgentActivity`
    // events by `agentThreadId` until each spawn reports its real receiver instead of guessing FIFO order.
    if (!tracked && agentThreadId && this.#pendingSpawnCalls.length > 1) {
      const queue = this.#earlySubagentEvents.get(agentThreadId) ?? [];
      queue.push({ item, turnId });
      this.#earlySubagentEvents.set(agentThreadId, queue);
      return;
    }
    // Reconcile a lone `spawnAgent` started (empty receivers) -> `subAgentActivity` -> `spawnAgent` completed (receiver assigned)
    // so both events share one stable tool ID and preserve the original assignment prompt.
    if (!tracked && agentThreadId && this.#pendingSpawnCalls.length === 1) {
      const pendingCallId = this.#pendingSpawnCalls.shift()!;
      const pendingCall = this.#subagentCalls.get(pendingCallId);
      if (pendingCall) {
        pendingCall.receivers.push(agentThreadId);
        const rawPath = typeof item.agentPath === "string" ? item.agentPath.trim() : "";
        const role = rawPath.replace(/^\/root\//, "").replace(/^\/+/, "").slice(0, 80) || undefined;
        const mergedStep: ChatStep = role
          ? { ...pendingCall.step, helper: { ...(pendingCall.step.helper ?? { mode: "tracked" }), mode: "tracked", role: pendingCall.step.helper?.role ?? role } }
          : pendingCall.step;
        pendingCall.step = mergedStep;
        tracked = { toolId: pendingCall.toolId, title: pendingCall.title, step: mergedStep, steps: 0, recent: [], activeItems: new Map() };
        this.#subagentThreads.set(agentThreadId, tracked);
      }
    }
    // Ignore unknown late subagent notices from a prior turn so they cannot create a phantom step in a newer turn.
    if (!tracked && turnId && this.#turn && turnId !== this.#turn) return;
    const rawPath = typeof item.agentPath === "string" ? item.agentPath.trim() : "";
    const label = rawPath.replace(/^\/root\//, "").replace(/^\/+/, "") || undefined;
    if (!tracked) {
      const toolId = agentThreadId ? `subagent-${turnId ?? this.#turn ?? this.#turnSeq}-${agentThreadId}` : String(item.id ?? "");
      if (!toolId) return;
      const title = label ? `Asked a helper: ${label}` : "Asked a helper";
      const step: ChatStep = {
        action: "helper",
        ...(label ? { target: label.slice(0, 300) } : {}),
        helper: { mode: "tracked", ...(label ? { role: label.slice(0, 80) } : {}) },
      };
      tracked = { toolId, title, step, steps: 0, recent: [], activeItems: new Map() };
      if (agentThreadId) this.#subagentThreads.set(agentThreadId, tracked);
    } else if (label && !tracked.step.helper?.role) {
      tracked.step = { ...tracked.step, helper: { ...(tracked.step.helper ?? { mode: "tracked" }), mode: "tracked", role: label.slice(0, 80) } };
    }
    const kind = String(item.kind ?? "");
    const mapped = codexSubagentState(kind);
    // Never let a trailing `completed` activity erase an earlier `failed` status or settled `detail`.
    if (tracked.settled === "failed" && mapped.status === "done") return;
    if (mapped.status === "running" && tracked.settled) return;
    if (mapped.status !== "running") {
      tracked.settled = mapped.status;
      const finishedStep = this.#finalizeHelperStep(tracked, mapped.outcome);
      this.#sink.helperProgress?.(tracked.toolId, null);
      this.#sink.tool(tracked.toolId, tracked.title, mapped.status, tracked.detail, finishedStep);
      return;
    }
    this.#sink.tool(tracked.toolId, tracked.title, "running", tracked.detail, tracked.step);
    this.#emitHelperProgress(tracked, kind === "waiting" ? "waiting" : "running");
  }

  #emitHelperProgress(
    tracked: { toolId: string; steps: number; recent: ChatHelperStep[]; activeItems: Map<string, ChatHelperStep> },
    state: ChatHelperProgress["state"],
    fallbackTitle?: string,
  ): void {
    const running = [...tracked.activeItems.values()].at(-1);
    const activity = running?.step;
    const activityTitle = running?.title ?? fallbackTitle;
    this.#sink.helperProgress?.(tracked.toolId, {
      state,
      ...(activity ? { activity } : {}),
      ...(activityTitle ? { activityTitle } : {}),
      ...(tracked.steps > 0 ? { steps: tracked.steps } : {}),
      ...(tracked.recent.length ? { recent: tracked.recent.map((entry) => ({ ...entry })) } : {}),
      lastActivityAt: new Date().toISOString(),
    });
  }

  #finalizeHelperStep(
    tracked: { step: ChatStep; steps: number },
    outcome: ChatHelperMeta["outcome"] | undefined,
  ): ChatStep {
    return {
      ...tracked.step,
      helper: {
        ...(tracked.step.helper ?? { mode: "tracked" }),
        mode: "tracked",
        ...(outcome ? { outcome } : {}),
        ...(tracked.steps > 0 ? { steps: tracked.steps } : {}),
        finishedAt: new Date().toISOString(),
      },
    };
  }

  #handleChildThreadItem(threadId: string, item: Message, completed: boolean): void {
    const tracked = this.#subagentThreads.get(threadId);
    if (!tracked || tracked.settled) return;
    const itemId = typeof item.id === "string" && item.id ? item.id : undefined;
    let title: string | undefined;
    let step: ChatStep | undefined;
    switch (item.type) {
      case "commandExecution":
        title = `Ran ${command(item.command)}`;
        step = commandStep(item.command, item.commandActions, this.#cwd);
        break;
      case "fileChange": {
        const changes = (Array.isArray(item.changes) ? item.changes : []).filter((entry): entry is Message => Boolean(entry && typeof entry === "object"));
        const paths = changes.map((each) => {
          const rawPath = String(each.path ?? "");
          return path.isAbsolute(rawPath) ? relativePath(this.#cwd, rawPath) || "." : rawPath;
        });
        const label = paths.length === 1 ? paths[0]! : `${paths.length} files`;
        title = `Edited ${label}`;
        step = paths.length === 1 ? { action: "edit", target: paths[0]! } : { action: "edit" };
        break;
      }
      case "mcpToolCall": {
        const mcp = codexMcpCall(item);
        title = mcp.title;
        step = mcp.step;
        break;
      }
      case "webSearch":
        title = `Searched the web${item.query ? ` for ${command(item.query)}` : ""}`;
        step = item.query ? { action: "web_search", target: String(item.query).slice(0, 300) } : { action: "web_search" };
        break;
      default:
        return;
    }
    const rawStatus: "running" | "done" | "failed" = !completed || item.status === "inProgress" ? "running" : item.status === "completed" || item.status === undefined ? "done" : "failed";
    const itemStatus: "running" | "done" | "failed" =
      rawStatus === "done" && item.type === "commandExecution" && typeof item.exitCode === "number" && item.exitCode !== 0 ? "failed" : rawStatus;
    const existing = itemId ? tracked.activeItems.get(itemId) : undefined;
    if (existing) {
      existing.status = itemStatus;
      if (itemStatus !== "running" && itemId) tracked.activeItems.delete(itemId);
    } else {
      const entry: ChatHelperStep = { title, status: itemStatus, step };
      tracked.steps += 1;
      tracked.recent.push(entry);
      if (tracked.recent.length > 6) tracked.recent.splice(0, tracked.recent.length - 6);
      if (itemStatus === "running" && itemId) tracked.activeItems.set(itemId, entry);
    }
    this.#emitHelperProgress(tracked, "running");
  }

  #replyServerRequest(id: unknown, token: symbol, payload: Message): void {
    const key = serverRequestKey(id);
    if (this.#pendingServerRequests.get(key) !== token) return;
    this.#pendingServerRequests.delete(key);
    this.#process.write({ id, ...payload });
  }

  async #answer(message: Message): Promise<void> {
    const params: Message = message.params ?? {};
    const requestKey = serverRequestKey(message.id);
    if (this.#pendingServerRequests.has(requestKey)) return;
    const token = Symbol();
    this.#pendingServerRequests.set(requestKey, token);
    const reply = (result: Message) => this.#replyServerRequest(message.id, token, { result });
    const failRequest = (code: number, text: string) => this.#replyServerRequest(message.id, token, { error: { code, message: text } });
    const decisions: unknown[] = Array.isArray(params.availableDecisions) ? params.availableDecisions : ["accept", "acceptForSession", "decline"];
    // Delegate "always" to Codex's native `acceptForSession` when available, while keeping a scoped fallback key.
    const ask = async (title: string, key: string | undefined, step?: ChatStep) => {
      const answer = await this.#sink.confirm({ title, ...(params.reason ? { detail: String(params.reason) } : {}), always: (decisions.includes("acceptForSession") || decisions.includes("accept")) && Boolean(key), ...(key ? { key } : {}), ...(step ? { step } : {}) });
      if (answer === "no") return "decline";
      if (answer === "always" && decisions.includes("acceptForSession")) return "acceptForSession";
      return "accept";
    };
    try {
      switch (message.method) {
        case "item/commandExecution/requestApproval": {
          const hasCommand = typeof params.command === "string" && params.command.trim().length > 0;
          const netHost = typeof params.networkApprovalContext?.host === "string" ? params.networkApprovalContext.host.trim() : "";
          const title = hasCommand ? `Run ${command(params.command)}` : netHost ? `Allow network access to ${netHost}` : "Allow network access";
          // The command where it runs; a request without one (network access) is yes or no only.
          const key = hasCommand ? commandPermissionKey("codex", params.command, params.cwd ?? null) : undefined;
          const step: ChatStep = hasCommand ? commandStep(params.command) : { action: "other", name: "network", target: netHost || "network access" };
          return reply({ decision: await ask(title, key, step) });
        }
        case "item/fileChange/requestApproval":
          if (this.#mode === "plan") return reply({ decision: "decline" });
          // Without a folder it doesn't say which files: yes or no only.
          return reply({ decision: await ask(params.grantRoot ? `Change files in ${params.grantRoot}` : "Change files", params.grantRoot ? pathPermissionKey("codex", "files", String(params.grantRoot)) : undefined, params.grantRoot ? { action: "edit", target: String(params.grantRoot) } : { action: "edit" }) });
        case "item/permissions/requestApproval": {
          const described = describeCodexPermissions(params.permissions, this.#cwd);
          if (!described) return reply({ permissions: {}, scope: "turn" });
          const answer = await this.#sink.confirm({
            title: described.title,
            ...(params.reason ? { detail: String(params.reason) } : {}),
            always: true,
            key: described.key,
            step: described.step,
          });
          if (answer === "no") return reply({ permissions: {}, scope: "turn" });
          // Always reply with turn scope so Codex never retains a silent native session grant after `chat_permissions --clear`
          // or a mode switch; answering "always" persists `described.key` in `<home>/permissions.json` so matching turns auto-approve.
          return reply({ permissions: described.granted, scope: "turn" });
        }
        case "item/tool/requestUserInput": {
          // Questions with choices: answered by each question's id; none when the person skips them.
          const questions = agentQuestions(params.questions, "codex");
          const answers = questions ? await this.#sink.questions(questions) : undefined;
          return reply({ answers: Object.fromEntries(Object.entries(answers ?? {}).map(([id, given]) => [id, { answers: given }])) });
        }
        case "mcpServer/elicitation/request": {
          // Require exact main-thread ownership and matching turn (when non-null) so foreign/stale requests cannot prompt.
          if (typeof params.threadId !== "string" || !this.#threadId || params.threadId !== this.#threadId) {
            return reply({ action: "decline" });
          }
          if (params.turnId !== null && params.turnId !== undefined && this.#turn && params.turnId !== this.#turn) {
            return reply({ action: "decline" });
          }
          return reply(await this.#answerElicitation(params));
        }
        default:
          // Sign-in forms and other requests need their own cards; until then Codex hears no.
          failRequest(-32601, `OhMyGame doesn't handle ${message.method} yet.`);
      }
    } catch (cause) {
      failRequest(-32603, cause instanceof Error ? cause.message : String(cause));
    }
  }

  /**
   * Handles Codex `mcpServer/elicitation/request` (native MCP, `computer_use`, and `browser_use` prompts).
   * Always requires explicit human interaction: never auto-approved in `auto`/`bypass`, never saved as `always`,
   * and never auto-answered by the `chat.answerAfter` timer.
   */
  async #answerElicitation(params: Message): Promise<Message> {
    const serverName = typeof params.serverName === "string" && params.serverName.trim() ? params.serverName.trim() : "MCP";
    const mode = typeof params.mode === "string" ? params.mode : "";
    const meta = params._meta && typeof params._meta === "object" && !Array.isArray(params._meta) ? (params._meta as Message) : undefined;
    // Defer device verification and URL handoff modes until dedicated secure UI flows exist.
    if (mode === "openai/userVerification" || mode === "url") {
      return { action: "decline" };
    }
    if (mode !== "form" && mode !== "openai/form" && mode !== "openaiForm") {
      return { action: "decline" };
    }
    // Decline unsupported credential or extended-only workflows that OhMyGame's chat cards cannot faithfully represent.
    if (meta?.credential_id || meta?.codex_strict_auto_review === true) {
      return { action: "decline" };
    }
    const extElicitation = meta?.["openai/elicitation"] && typeof meta["openai/elicitation"] === "object" ? (meta["openai/elicitation"] as Message) : undefined;
    if (extElicitation?.requestedSchema) {
      return { action: "decline" };
    }
    const message = typeof params.message === "string" && params.message.trim() ? params.message.trim() : `${serverName} requests approval`;
    const metaDetail = formatElicitationMeta(serverName, message, meta);
    const parsedForm = parseElicitationForm(params.requestedSchema, serverName, metaDetail ?? message);
    if (!parsedForm) {
      return { action: "decline" };
    }
    if (!parsedForm.fields.length) {
      const answer = await this.#sink.confirm({
        title: oneLine(`${serverName}: ${message}`, 140),
        ...(metaDetail ? { detail: metaDetail } : {}),
        always: false,
        explicit: true,
        step: { action: "other", name: serverName, target: oneLine(message, 120) },
      });
      return answer === "yes" ? { action: "accept", content: {} } : { action: "decline" };
    }
    const answers = await this.#sink.questions(parsedForm.questions, { explicit: true });
    if (!answers) return { action: "cancel" };
    const content = buildElicitationContent(parsedForm.fields, answers);
    if (!content) return { action: "decline" };
    return { action: "accept", content };
  }
}

/**
 * Parses Codex's `AgentMessageThreadItem.questions` (`AsyncUserInputQuestion[]`: `{ title, options?: string[] | null }`)
 * into OhMyGame's `ChatQuestion[]`. Always allows free-text answers because responses steer the active turn.
 */
function codexAsyncQuestions(value: unknown): ChatQuestion[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return undefined;
  const questions: ChatQuestion[] = [];
  for (const [index, raw] of value.entries()) {
    const question = raw as Record<string, unknown> | null;
    if (!question || typeof question !== "object") return undefined;
    const title = typeof question.title === "string" ? question.title.trim() : "";
    if (!title) return undefined;
    const rawOptions = question.options ?? [];
    if (!Array.isArray(rawOptions) || rawOptions.length > 20) return undefined;
    const seen = new Set<string>();
    const options: ChatQuestion["options"] = [];
    for (const rawOption of rawOptions) {
      if (typeof rawOption !== "string") return undefined;
      const label = rawOption.trim();
      if (!label || label.length > 2000) return undefined;
      if (seen.has(label)) continue;
      seen.add(label);
      options.push({ label });
    }
    questions.push({ id: String(index), question: title, options, other: true });
  }
  return questions;
}

/** Formats a Codex `FileSystemPath` entry for user disclosure; returns undefined if it cannot be described accurately. */
function formatCodexFileSystemPath(raw: unknown, cwd: string): string | undefined {
  const formatPath = (file: string) => (path.isAbsolute(file) ? relativePath(cwd, file) || "." : file);
  if (!raw || typeof raw !== "object") return undefined;
  const spec = raw as Message;
  switch (spec.type) {
    case "path":
      return typeof spec.path === "string" && spec.path.trim() ? formatPath(spec.path.trim()) : undefined;
    case "glob_pattern":
      return typeof spec.pattern === "string" && spec.pattern.trim() ? spec.pattern.trim() : undefined;
    case "special": {
      const value = spec.value && typeof spec.value === "object" ? (spec.value as Message) : undefined;
      if (!value) return undefined;
      switch (value.kind) {
        case "root":
          return "/";
        case "minimal":
          return "minimal paths";
        case "tmpdir":
          return "$TMPDIR";
        case "slash_tmp":
          return "/tmp";
        case "project_roots":
          if (value.subpath !== null && value.subpath !== undefined && typeof value.subpath !== "string") return undefined;
          return typeof value.subpath === "string" && value.subpath.trim() ? `project roots/${value.subpath.trim()}` : "project roots";
        case "unknown":
          if (typeof value.path !== "string" || !value.path.trim()) return undefined;
          if (value.subpath !== null && value.subpath !== undefined && typeof value.subpath !== "string") return undefined;
          return typeof value.subpath === "string" && value.subpath.trim() ? `${value.path.trim()}/${value.subpath.trim()}` : value.path.trim();
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

/**
 * Validates Codex's requested additional permissions and discloses every requested grant with its access level.
 * Fails closed (`undefined`) if the request includes unknown fields or entries that cannot be accurately described.
 */
function describeCodexPermissions(raw: unknown, cwd: string): { granted: Message; title: string; key: string; step: ChatStep } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const req = raw as Message;
  for (const [field, value] of Object.entries(req)) {
    if (value !== null && value !== undefined && field !== "network" && field !== "fileSystem") return undefined;
  }
  const granted: Message = {};
  const parts: string[] = [];
  if (req.network !== null && req.network !== undefined) {
    if (typeof req.network !== "object" || Array.isArray(req.network)) return undefined;
    const net = req.network as Message;
    for (const [field, value] of Object.entries(net)) {
      if (value !== null && value !== undefined && field !== "enabled") return undefined;
    }
    if (net.enabled !== null && net.enabled !== undefined && typeof net.enabled !== "boolean") return undefined;
    if (net.enabled === true) {
      granted.network = { enabled: true };
      parts.push("network access");
    }
  }
  if (req.fileSystem !== null && req.fileSystem !== undefined) {
    if (typeof req.fileSystem !== "object" || Array.isArray(req.fileSystem)) return undefined;
    const fsReq = req.fileSystem as Message;
    for (const [field, value] of Object.entries(fsReq)) {
      if (value !== null && value !== undefined && field !== "read" && field !== "write" && field !== "entries" && field !== "globScanMaxDepth") return undefined;
    }
    const formatPath = (file: string) => (path.isAbsolute(file) ? relativePath(cwd, file) || "." : file);
    const parsePaths = (value: unknown): string[] | undefined => {
      if (value === null || value === undefined) return [];
      if (!Array.isArray(value)) return undefined;
      const out: string[] = [];
      for (const each of value) {
        if (typeof each !== "string" || !each.trim()) return undefined;
        out.push(each);
      }
      return out;
    };
    const readPaths = parsePaths(fsReq.read);
    const writePaths = parsePaths(fsReq.write);
    if (!readPaths || !writePaths) return undefined;
    if (fsReq.globScanMaxDepth !== undefined && fsReq.globScanMaxDepth !== null && (typeof fsReq.globScanMaxDepth !== "number" || !Number.isFinite(fsReq.globScanMaxDepth))) return undefined;
    const rawEntries = fsReq.entries;
    if (rawEntries !== undefined && rawEntries !== null && !Array.isArray(rawEntries)) return undefined;
    const entries: Message[] = [];
    const reads = readPaths.map(formatPath);
    const writes = writePaths.map(formatPath);
    const denies: string[] = [];
    for (const rawEntry of (rawEntries ?? []) as unknown[]) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return undefined;
      const entry = rawEntry as Message;
      for (const [field, value] of Object.entries(entry)) {
        if (value !== null && value !== undefined && field !== "path" && field !== "access") return undefined;
      }
      const label = formatCodexFileSystemPath(entry.path, cwd);
      if (!label) return undefined;
      if (entry.access === "read") reads.push(label);
      else if (entry.access === "write") writes.push(label);
      else if (entry.access === "deny") denies.push(label);
      else return undefined;
      entries.push(entry);
    }
    if (readPaths.length || writePaths.length || entries.length) {
      granted.fileSystem = {
        read: readPaths.length ? readPaths : null,
        write: writePaths.length ? writePaths : null,
        ...(entries.length ? { entries } : {}),
        ...(typeof fsReq.globScanMaxDepth === "number" ? { globScanMaxDepth: fsReq.globScanMaxDepth } : {}),
      };
      const uniqueReads = [...new Set(reads)];
      const uniqueWrites = [...new Set(writes)];
      const uniqueDenies = [...new Set(denies)];
      if (uniqueReads.length) parts.push(`read ${uniqueReads.join(", ")}`);
      if (uniqueWrites.length) parts.push(`write ${uniqueWrites.join(", ")}`);
      if (uniqueDenies.length) parts.push(`deny ${uniqueDenies.join(", ")}`);
    }
  }
  if (!Object.keys(granted).length || !parts.length) return undefined;
  const summary = parts.join("; ");
  const title = `Allow ${summary}`;
  const key = `codex\0permissions\0${JSON.stringify(granted)}`;
  // Always populate `step.target` with the full permission breakdown so web approval cards disclose every grant.
  const step: ChatStep = { action: "other", name: "permissions", target: summary };
  return { granted, title, key, step };
}

/** The account's usage windows from `account/rateLimits/updated` (as OhMyGame reads them): each bucket's primary and secondary. */
export function codexLimits(value: Message): AgentLimit[] {
  const buckets: Message = value?.rateLimitsByLimitId && typeof value.rateLimitsByLimitId === "object" ? value.rateLimitsByLimitId : { codex: value?.rateLimits };
  const limits: AgentLimit[] = [];
  for (const [bucket, windows] of Object.entries(buckets))
    for (const name of ["primary", "secondary"]) {
      const window = (windows as Message | undefined)?.[name];
      if (typeof window?.usedPercent !== "number") continue;
      limits.push({ id: `${bucket}/${name}`, usedPercent: Math.max(0, Math.min(100, window.usedPercent)), ...(typeof window.windowDurationMins === "number" ? { windowMinutes: window.windowDurationMins } : {}), ...(typeof window.resetsAt === "number" ? { resetsAt: window.resetsAt } : {}) });
    }
  return limits;
}

function changeVerb(kind: unknown): string {
  const record = kind && typeof kind === "object" ? (kind as Message) : undefined;
  if (record?.type === "add") return "Added";
  if (record?.type === "delete") return "Deleted";
  if (record?.type === "update" && typeof record.move_path === "string" && record.move_path) return "Moved";
  return "Updated";
}

/** Formats a Codex `fileChange` item: preserves diffs on completion and warns on batch or partial failure (#1364). */
function codexFileChange(item: Message, cwd: string, completed: boolean): { title: string; status: "running" | "done" | "failed"; detail?: string; step: ChatStep } {
  const changes = (Array.isArray(item.changes) ? item.changes : []).filter((entry): entry is Message => Boolean(entry && typeof entry === "object"));
  const rel = (raw: unknown) => {
    const value = String(raw ?? "");
    return value && path.isAbsolute(value) ? relativePath(cwd, value) || "." : value;
  };
  const files = changes
    .map((change) => {
      const moved = change.kind && typeof change.kind === "object" && typeof change.kind.move_path === "string" && change.kind.move_path ? rel(change.kind.move_path) : undefined;
      return moved || rel(change.path);
    })
    .filter(Boolean);
  const step: ChatStep = files.length ? { action: "edit", target: files.join(", ") } : { action: "edit" };
  const title = `Edited ${files.length ? files.join(", ") : "files"}`;
  if (!completed || item.status === "inProgress") return { title, status: "running", step };

  const failedItem = (change: Message) => change.status === "failed" || change.status === "declined" || Boolean(change.error);
  const anyFailed = changes.some(failedItem);
  if (item.status !== "completed" || anyFailed) {
    const lines = changes.map((change) => {
      const file = rel(change.path);
      const moved = change.kind && typeof change.kind === "object" && typeof change.kind.move_path === "string" && change.kind.move_path ? rel(change.kind.move_path) : undefined;
      const label = moved && moved !== file ? `${file} -> ${moved}` : file;
      const err = typeof change.error === "string" ? change.error : typeof change.error?.message === "string" ? change.error.message : undefined;
      const state = failedItem(change) ? `failed${err ? `: ${err}` : ""}` : change.status === "completed" ? "applied" : item.status === "declined" ? "declined" : "not applied";
      return `${label} (${state})`;
    });
    const reason = typeof item.error?.message === "string" && item.error.message.trim() ? item.error.message.trim() : undefined;
    const warning =
      item.status === "declined"
        ? "File change declined; earlier writes in this batch may still be on disk."
        : changes.length > 1 || anyFailed
          ? "File change partially failed; earlier writes in this batch may still be on disk."
          : "File change failed.";
    return { title, status: "failed", detail: [reason, warning, ...lines].filter(Boolean).join("\n"), step };
  }

  const sections = changes.map((change) => {
    const file = rel(change.path);
    const moved = change.kind && typeof change.kind === "object" && typeof change.kind.move_path === "string" && change.kind.move_path ? rel(change.kind.move_path) : undefined;
    const header = `${changeVerb(change.kind)} ${moved && moved !== file ? `${file} -> ${moved}` : file}`;
    const diff = typeof change.diff === "string" ? change.diff.trimEnd() : "";
    return diff ? `${header}\n${diff}` : header;
  });
  return { title, status: "done", ...(sections.length ? { detail: sections.join("\n\n") } : {}), step };
}

/** Extracts structured HTTP status, error code, and details from a Codex `turn.error` payload. */
function codexTurnDiagnostics(
  error: Message | undefined,
  provider: string,
  model: string | undefined,
  retries: number,
): ChatErrorDiagnostics {
  let code: string | undefined;
  let status: number | undefined;
  const info = error?.codexErrorInfo;
  if (typeof info === "string" && info) {
    code = info;
  } else if (info && typeof info === "object") {
    const entries = Object.entries(info as Record<string, unknown>);
    if (entries.length) {
      const [keyName, inner] = entries[0]!;
      code = keyName;
      const nestedStatus = (inner as Message | undefined)?.httpStatusCode;
      if (typeof nestedStatus === "number") status = nestedStatus;
    }
  }
  if (status === undefined && typeof error?.httpStatusCode === "number") status = error.httpStatusCode;
  const additional = typeof error?.additionalDetails === "string" && error.additionalDetails.trim() ? error.additionalDetails.trim() : undefined;
  const message = typeof error?.message === "string" && error.message.trim() ? error.message.trim() : undefined;
  return {
    provider,
    ...(model ? { model } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retries ? { retries } : {}),
    ...(code ? { code } : {}),
    ...(additional || message ? { detail: additional ?? message } : {}),
  };
}

function serverRequestKey(id: unknown): string {
  return `${typeof id}:${String(id)}`;
}

/** Discloses non-empty metadata fields carried on Codex `mcpServer/elicitation/request` prompts. */
function formatElicitationMeta(serverName: string, message: string, meta: Message | undefined): string | undefined {
  const lines = [message];
  if (meta) {
    const append = (label: string, value: unknown) => {
      if (typeof value === "string" && value.trim()) lines.push(`${label}: ${value.trim()}`);
    };
    append("Detail", meta.subtitle);
    append("Tool", meta.tool_name);
    append("Connector", meta.connector_id);
    append("Origin", meta.origin);
    if (typeof meta.frame_origin === "string" && meta.frame_origin.trim() && meta.frame_origin !== meta.origin) {
      append("Frame", meta.frame_origin);
    }
    append("Risk", meta.riskLevel);
    if (typeof meta.tool_params_display === "string" && meta.tool_params_display.trim()) {
      lines.push(meta.tool_params_display.trim().slice(0, 600));
    }
  }
  if (lines.length === 1 && lines[0] === `${serverName} requests approval`) return undefined;
  return lines.join("\n");
}

interface ElicitationField {
  /** Safe synthetic question ID (`f0`, `f1`, …) so untrusted schema keys never reach JS object prototypes. */
  id: string;
  key: string;
  kind: "boolean" | "string" | "number" | "integer" | "enum" | "multi-enum";
  labelToValue?: Map<string, string>;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
}

const MAX_ELICITATION_FIELDS = 4;
const UNSAFE_SCHEMA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseEnumOptions(
  titled: unknown,
  values: unknown,
  names: unknown,
): { options: ChatQuestion["options"]; labelToValue: Map<string, string> } | undefined {
  const labelToValue = new Map<string, string>();
  const options: ChatQuestion["options"] = [];
  if (Array.isArray(titled)) {
    for (const entry of titled as Message[]) {
      if (typeof entry?.const !== "string" || typeof entry?.title !== "string") return undefined;
      const label = entry.title.trim() || entry.const;
      if (!labelToValue.has(label)) {
        labelToValue.set(label, entry.const);
        options.push({ label });
      }
    }
  } else if (Array.isArray(values)) {
    const labelList = Array.isArray(names) ? names : [];
    for (let i = 0; i < values.length; i++) {
      const val = values[i];
      if (typeof val !== "string") return undefined;
      const label = typeof labelList[i] === "string" && (labelList[i] as string).trim() ? (labelList[i] as string).trim() : val;
      if (!labelToValue.has(label)) {
        labelToValue.set(label, val);
        options.push({ label });
      }
    }
  } else {
    return undefined;
  }
  return options.length && options.length <= 20 ? { options, labelToValue } : undefined;
}

/** Parses a standard MCP `requestedSchema` object into OhMyGame `ChatQuestion[]`, returning undefined if unsupported. */
function parseElicitationForm(
  raw: unknown,
  serverName: string,
  contextText: string,
): { fields: ElicitationField[]; questions: ChatQuestion[] } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const schema = raw as Message;
  if (schema.type !== "object") return undefined;
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  const entries = Object.entries(props as Record<string, unknown>);
  if (entries.length === 0) return { fields: [], questions: [] };
  if (entries.length > MAX_ELICITATION_FIELDS) return undefined;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((each): each is string => typeof each === "string") : []);
  const fields: ElicitationField[] = [];
  const questions: ChatQuestion[] = [];
  for (let idx = 0; idx < entries.length; idx++) {
    const [key, rawProp] = entries[idx]!;
    if (!key || UNSAFE_SCHEMA_KEYS.has(key) || !rawProp || typeof rawProp !== "object" || Array.isArray(rawProp)) return undefined;
    // OhMyGame's chat questionnaire requires every displayed question to be answered; fail closed on optional fields.
    if (!required.has(key)) return undefined;
    const prop = rawProp as Message;
    const id = `f${idx}`;
    const title = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key;
    const desc = typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;
    const baseQuestion = desc && desc !== title ? `${title} — ${desc}` : title;
    const questionText = idx === 0 ? `[${serverName}] ${contextText}\n${baseQuestion}` : baseQuestion;
    const header = title.slice(0, 40);
    if (prop.type === "boolean") {
      fields.push({ id, key, kind: "boolean" });
      questions.push({ id, header, question: questionText, options: [{ label: "Yes" }, { label: "No" }], other: false });
      continue;
    }
    if (prop.type === "string" && (Array.isArray(prop.enum) || Array.isArray(prop.oneOf))) {
      const parsed = parseEnumOptions(prop.oneOf, prop.enum, prop.enumNames);
      if (!parsed) return undefined;
      fields.push({ id, key, kind: "enum", labelToValue: parsed.labelToValue });
      questions.push({ id, header, question: questionText, options: parsed.options, other: false });
      continue;
    }
    if (prop.type === "array" && prop.items && typeof prop.items === "object") {
      const items = prop.items as Message;
      const parsed = parseEnumOptions(items.anyOf, items.enum, undefined);
      if (!parsed) return undefined;
      fields.push({
        id,
        key,
        kind: "multi-enum",
        labelToValue: parsed.labelToValue,
        ...(typeof prop.minItems === "number" ? { minItems: prop.minItems } : {}),
        ...(typeof prop.maxItems === "number" ? { maxItems: prop.maxItems } : {}),
      });
      questions.push({ id, header, question: questionText, options: parsed.options, multiple: true, other: false });
      continue;
    }
    if (prop.type === "string") {
      if (prop.format !== undefined && prop.format !== null) return undefined;
      fields.push({
        id,
        key,
        kind: "string",
        ...(typeof prop.minLength === "number" ? { minLength: prop.minLength } : {}),
        ...(typeof prop.maxLength === "number" ? { maxLength: prop.maxLength } : {}),
      });
      questions.push({ id, header, question: questionText, options: [], other: true });
      continue;
    }
    if (prop.type === "number" || prop.type === "integer") {
      fields.push({
        id,
        key,
        kind: prop.type,
        ...(typeof prop.minimum === "number" ? { min: prop.minimum } : {}),
        ...(typeof prop.maximum === "number" ? { max: prop.maximum } : {}),
      });
      questions.push({ id, header, question: questionText, options: [], other: true });
      continue;
    }
    return undefined;
  }
  return { fields, questions };
}

/** Converts user question answers into typed MCP elicitation `content`, returning undefined on invalid values. */
function buildElicitationContent(fields: readonly ElicitationField[], answers: Record<string, string[]>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const given = answers[field.id] ?? [];
    if (!given.length) return undefined;
    if (field.kind === "boolean") {
      const value = given[0]!.trim().toLowerCase();
      if (value === "yes" || value === "true") out[field.key] = true;
      else if (value === "no" || value === "false") out[field.key] = false;
      else return undefined;
    } else if (field.kind === "enum") {
      const mapped = field.labelToValue?.get(given[0]!);
      if (mapped === undefined) return undefined;
      out[field.key] = mapped;
    } else if (field.kind === "multi-enum") {
      const mapped: string[] = [];
      for (const label of given) {
        const value = field.labelToValue?.get(label);
        if (value === undefined) return undefined;
        mapped.push(value);
      }
      if (field.minItems !== undefined && mapped.length < field.minItems) return undefined;
      if (field.maxItems !== undefined && mapped.length > field.maxItems) return undefined;
      out[field.key] = mapped;
    } else if (field.kind === "string") {
      const text = given[0]!;
      if (field.minLength !== undefined && text.length < field.minLength) return undefined;
      if (field.maxLength !== undefined && text.length > field.maxLength) return undefined;
      out[field.key] = text;
    } else {
      const num = Number(given[0]!.trim());
      if (!Number.isFinite(num)) return undefined;
      if (field.kind === "integer" && !Number.isInteger(num)) return undefined;
      if (field.min !== undefined && num < field.min) return undefined;
      if (field.max !== undefined && num > field.max) return undefined;
      out[field.key] = num;
    }
  }
  return out;
}

/** Normalizes Codex `subAgentActivity.kind` and `CollabAgentStatus` strings into tool status + helper outcome. */
function codexSubagentState(raw: string): { status: "running" | "done" | "failed"; outcome?: ChatHelperMeta["outcome"] } {
  switch (raw) {
    case "completed":
      return { status: "done", outcome: "completed" };
    case "interrupted":
    case "cancelled":
    case "canceled":
    case "stopped":
    case "aborted":
    case "shutdown":
      return { status: "failed", outcome: "interrupted" };
    case "errored":
    case "failed":
    case "timeout":
    case "timedOut":
    case "timed_out":
    case "notFound":
      return { status: "failed", outcome: "failed" };
    default:
      return { status: "running" };
  }
}
