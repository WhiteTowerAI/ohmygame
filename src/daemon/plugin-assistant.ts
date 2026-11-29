import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { RuntimeModel } from "./agent.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentRunResult } from "./agent-runtimes/service.js";
import type { AgentModel } from "../shared/contracts.js";
import { PluginModelError, type PluginModels } from "./plugin-models.js";
import { responseText } from "./text-models.js";
import {
  PLUGIN_ASSISTANT_LIMITS,
  type PluginAssistantEntry,
  type PluginAssistantEvent,
  type PluginAssistantRequest,
  type PluginAssistantResult,
  type PluginAssistantToolUse,
} from "../shared/plugin-assistant.js";

// A panel's assistant (`host.assistant.run`): the app runs the person's model
// with the plugin's own tools and keeps the conversation for each panel of
// each project, apart from the project's chats. A Pi model runs in a loop,
// each step one request to the model under the plugin's model limits; a
// coding agent's model runs one sealed turn, each tool call a step, and
// continues its own session in the panel's next run.

type Context = Parameters<ModelRuntime["completeSimple"]>[1];
type Message = Context["messages"][number];

/** A conversation as it is kept: what a later version can tell apart. 2 adds the agent's `session`. */
const THREAD_VERSION = 2;
/** What a tool stopped with the run answered, as the model reads it again. */
const STOPPED_TOOL = "Stopped by the person before it finished.";
/** A kept step that said nothing, as the model reads it again. */
const NO_ANSWER = "(No answer.)";

/** A coding agent's own session for a panel's conversation, which its next run continues. */
interface AgentSession {
  runtime: string;
  model: string;
  id: string;
  /** A hash of the instructions and tools it began with, which a continued session keeps. */
  setup: string;
  /** How many entries the conversation had when it was kept, so one changed since starts again. */
  entries: number;
}

interface Thread {
  entries: PluginAssistantEntry[];
  session?: AgentSession;
}

export class PluginAssistantError extends Error {
  constructor(message: string, readonly statusCode: 400 | 409 | 500) {
    super(message);
  }
}

/** One of the plugin's tools as the assistant may use it: it answers with text, or throws why it failed. */
export interface PluginAssistantTool {
  name: string;
  description: string;
  /** Its input's JSON Schema. */
  parameters: unknown;
  run(input: unknown, signal: AbortSignal): Promise<string>;
}

export interface PluginAssistantRun {
  projectId: string;
  workspacePath: string;
  /** `publisher/name`. */
  plugin: string;
  panel: string;
  request: PluginAssistantRequest;
  tools: PluginAssistantTool[];
  onEvent(event: PluginAssistantEvent): void;
  signal: AbortSignal;
}

export class PluginAssistant {
  /** Conversations a run is adding to now; each runs one at a time. */
  readonly #running = new Set<string>();

  constructor(private readonly options: { directory: string; models: PluginModels }) {}

  /** A panel's conversation, oldest first. */
  async history(projectId: string, plugin: string, panel: string): Promise<PluginAssistantEntry[]> {
    return (await this.#read(this.#file(projectId, plugin, panel))).entries;
  }

  /** Forgets a panel's conversation, as the person may ask to start over. */
  async clear(projectId: string, plugin: string, panel: string): Promise<void> {
    const file = this.#file(projectId, plugin, panel);
    if (this.#running.has(file)) throw new PluginAssistantError("The assistant is still answering. Stop it first.", 409);
    await rm(file, { force: true });
  }

  async run(run: PluginAssistantRun): Promise<PluginAssistantResult> {
    const file = this.#file(run.projectId, run.plugin, run.panel);
    if (this.#running.has(file)) throw new PluginAssistantError("The assistant is still answering in this panel. Wait for it, or stop it.", 409);
    this.#running.add(file);
    try {
      return await this.#run(run, file);
    } finally {
      this.#running.delete(file);
    }
  }

  async #run(run: PluginAssistantRun, file: string): Promise<PluginAssistantResult> {
    const { request, signal } = run;
    // Read first, so a conversation that can't be read is never written over.
    const thread = await this.#read(file);
    const chosen = await this.options.models.choose(run.workspacePath, request.model);
    if (request.images?.length && !chosen.images)
      throw new PluginModelError(`${chosen.name} doesn't read images. Pick a model from models.list whose images is true.`, 400);
    if (chosen.kind === "agent") return this.#runAgent(run, file, thread, chosen.model);
    const kept = thread.entries;
    const model = chosen.model;
    const runtime = await this.options.models.runtime();
    const tools = new Map(run.tools.map((tool) => [tool.name, tool]));
    const context: Context = {
      ...(request.system ? { systemPrompt: request.system } : {}),
      messages: [
        ...this.#messages(model, kept),
        this.options.models.message(model, { role: "user", text: request.text, ...(request.images ? { images: request.images } : {}) }),
      ],
      ...(tools.size ? { tools: run.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters as never })) } : {}),
    };
    const at = () => new Date().toISOString();
    const added: PluginAssistantEntry[] = [{ role: "user", text: request.text, ...(request.images?.length ? { images: request.images.length } : {}), at: at() }];
    const usage = { input: 0, output: 0 };
    let text = "";
    let steps = 0;
    let stopped: PluginAssistantResult["stopped"];
    try {
      for (;;) {
        if (steps === PLUGIN_ASSISTANT_LIMITS.steps) {
          stopped = "steps";
          break;
        }
        steps++;
        // Each step gets the conversation as it is then.
        const response = await this.options.models.ask(run.plugin, runtime, model, { ...context, messages: [...context.messages] }, request.maxTokens, signal);
        usage.input += response.usage?.input ?? 0;
        usage.output += response.usage?.output ?? 0;
        if (response.stopReason === "error")
          throw new PluginModelError(response.errorMessage?.trim() || "The model couldn't answer. Try again or pick another model.", 502);
        const said = responseText(response);
        if (said) {
          text = said;
          run.onEvent({ type: "text", text: said });
        }
        const calls = response.content.filter((part) => part.type === "toolCall");
        const step: Extract<PluginAssistantEntry, { role: "assistant" }> = { role: "assistant", text: said, at: at() };
        context.messages.push(response);
        if (response.stopReason !== "toolUse" || !calls.length) {
          added.push(step);
          if (response.stopReason === "length") stopped = "length";
          break;
        }
        step.tools = [];
        // Kept with the step as each answers, so a stopped run keeps what its tools did.
        added.push(step);
        for (const call of calls) {
          // Stopped between tools, it fails as a stopped model request does.
          if (signal.aborted) throw new PluginModelError("Cancelled", 409);
          run.onEvent({ type: "tool", id: call.id, name: call.name, input: call.arguments });
          const used: PluginAssistantToolUse = { id: call.id, name: call.name, input: call.arguments, result: "" };
          const tool = tools.get(call.name);
          try {
            if (!tool) throw new Error(`There is no tool named ${call.name}. The tools: ${[...tools.keys()].join(", ") || "none"}`);
            used.result = cut(await tool.run(call.arguments, signal));
          } catch (cause) {
            if (signal.aborted) {
              // Kept with its call, so the conversation read again pairs each call with an answer.
              step.tools.push({ ...used, result: STOPPED_TOOL, error: true });
              throw new PluginModelError("Cancelled", 409);
            }
            used.result = cut(cause instanceof Error ? cause.message : String(cause));
            used.error = true;
          }
          step.tools.push(used);
          run.onEvent({ type: "tool.result", id: used.id, name: used.name, result: used.result, ...(used.error ? { error: true as const } : {}) });
          context.messages.push({
            role: "toolResult", toolCallId: call.id, toolName: call.name,
            content: [{ type: "text", text: used.result }], isError: Boolean(used.error), timestamp: Date.now(),
          } as Message);
        }
      }
    } finally {
      // A run that answered at least once keeps what it did, even if it stopped after.
      if (added.length > 1) await this.#write(file, run.plugin, run.panel, [...kept, ...added]);
    }
    return { text, model: { provider: model.provider, id: model.id }, usage, steps, ...(stopped ? { stopped } : {}) };
  }

  /**
   * A run on a coding agent's model: one sealed turn with the plugin's tools,
   * which continues the agent's session from the panel's last run when it
   * can, or starts one told the conversation so far. Each tool call is a
   * step; the call past the last step stops the turn.
   */
  async #runAgent(run: PluginAssistantRun, file: string, thread: Thread, model: AgentModel): Promise<PluginAssistantResult> {
    const { request, signal } = run;
    const kept = thread.entries;
    const system = request.system ?? "";
    // An agent keeps a session's tools as they were, so a plugin whose tools changed starts a new one.
    const setup = createHash("sha256").update(JSON.stringify([system, run.tools.map((tool) => [tool.name, tool.description, tool.parameters])])).digest("hex");
    const previous = thread.session;
    const resumable = previous && previous.runtime === model.provider && previous.model === model.id && previous.setup === setup && previous.entries === kept.length ? previous.id : undefined;
    const at = () => new Date().toISOString();
    const added: PluginAssistantEntry[] = [{ role: "user", text: request.text, ...(request.images?.length ? { images: request.images.length } : {}), at: at() }];
    type Step = Extract<PluginAssistantEntry, { role: "assistant" }> & { tools: PluginAssistantToolUse[] };
    const steps: Step[] = [];
    let step: Step = { role: "assistant", text: "", tools: [], at: at() };
    const limit = new AbortController();
    let calls = 0;
    /** Tools still running, which the turn can end before; their calls are kept once they settle. */
    const running = new Set<Promise<unknown>>();
    /** The agent's latest text block, and the last one the page heard. */
    let text = "";
    let told = "";
    let session: AgentSession | undefined;
    // Each text block is one step's text, told once it is done: before a tool call or at the end.
    const tell = () => {
      if (!text || text === told) return;
      told = text;
      run.onEvent({ type: "text", text });
      if (step.tools.length) {
        steps.push(step);
        step = { role: "assistant", text: "", tools: [], at: at() };
      }
      step.text = text;
    };
    const tools = run.tools.map((tool): ToolDefinition => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters as never,
      execute: async (id: string, input: unknown, stop: AbortSignal) => {
        if (limit.signal.aborted) throw new Error(PAST_STEPS);
        tell();
        run.onEvent({ type: "tool", id, name: tool.name, input });
        const used: PluginAssistantToolUse = { id, name: tool.name, input, result: "" };
        const using = (async () => {
          try {
            used.result = cut(await tool.run(input, stop));
          } catch (cause) {
            used.result = cut(stop.aborted ? STOPPED_TOOL : cause instanceof Error ? cause.message : String(cause));
            used.error = true;
          }
          step.tools.push(used);
          run.onEvent({ type: "tool.result", id, name: tool.name, result: used.result, ...(used.error ? { error: true as const } : {}) });
        })();
        running.add(using);
        await using;
        running.delete(using);
        if (used.error) throw new Error(used.result);
        return { content: [{ type: "text" as const, text: used.result }], details: {} };
      },
    }));
    const turn = (resume: string | undefined) => this.options.models.act(run.plugin, model, {
      instructions: system,
      prompt: resume ? request.text : agentPrompt(kept, request.text),
      ...(request.images?.length ? { images: request.images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.type })) } : {}),
      ...(tools.length ? { tools } : {}),
      ...(resume ? { resume } : {}),
      keepSession: true,
      // Each call is a step, one refused for its arguments too; the call past the last stops the turn.
      onToolCall: () => {
        if (++calls > PLUGIN_ASSISTANT_LIMITS.steps) limit.abort();
      },
      onText: (said) => {
        text = said;
      },
    }, PLUGIN_ASSISTANT_LIMITS.agentTurnMs, signal, limit.signal);
    let result: AgentRunResult | undefined;
    try {
      try {
        result = await turn(resumable);
      } catch (cause) {
        // A session the agent can't continue starts again, if nothing happened in it yet.
        if (!resumable || signal.aborted || limit.signal.aborted || calls || text) throw cause;
        result = await turn(undefined);
      }
      if (result.nativeSession) session = { runtime: model.provider, model: model.id, id: result.nativeSession, setup, entries: 0 };
    } catch (cause) {
      if (!limit.signal.aborted || signal.aborted) throw cause;
    } finally {
      // A stopped turn can end before its tool does; the tool's call is kept once it settles.
      await Promise.all(running);
      if (result?.text) text = result.text;
      tell();
      if (step.text || step.tools.length) steps.push(step);
      for (const done of steps) added.push(done.tools.length ? done : { role: "assistant", text: done.text, at: done.at });
      // A run that answered at least once keeps what it did, even if it stopped after.
      if (added.length > 1) await this.#write(file, run.plugin, run.panel, [...kept, ...added], session);
    }
    const stopped = limit.signal.aborted;
    return {
      text: told,
      model: { provider: model.provider, id: model.id },
      usage: { input: result?.usage?.input ?? 0, output: result?.usage?.output ?? 0 },
      steps: Math.min(calls, PLUGIN_ASSISTANT_LIMITS.steps) + (stopped ? 0 : 1),
      ...(stopped ? { stopped: "steps" as const } : {}),
    };
  }

  /** A kept conversation as the model reads it again. Images aren't kept, so it is told there were some. */
  #messages(model: RuntimeModel, entries: PluginAssistantEntry[]): Message[] {
    const messages: Message[] = [];
    for (const entry of entries) {
      if (entry.role === "user") {
        const images = entry.images ? `[${entry.images} image${entry.images === 1 ? "" : "s"} sent here, not kept]` : "";
        messages.push(this.options.models.message(model, { role: "user", text: [entry.text, images].filter(Boolean).join("\n\n") }));
        continue;
      }
      const tools = entry.tools ?? [];
      // A step that said nothing still answers its message, so messages keep taking turns.
      if (!entry.text && !tools.length) {
        messages.push(this.options.models.message(model, { role: "assistant", text: NO_ANSWER }));
        continue;
      }
      messages.push({
        role: "assistant",
        content: [
          ...(entry.text ? [{ type: "text" as const, text: entry.text }] : []),
          ...tools.map((tool) => ({ type: "toolCall" as const, id: tool.id, name: tool.name, arguments: (tool.input ?? {}) as never })),
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: tools.length ? "toolUse" : "stop",
        timestamp: Date.parse(entry.at) || Date.now(),
      } as Message);
      for (const tool of tools)
        messages.push({ role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: tool.result }], isError: Boolean(tool.error), timestamp: Date.now() } as Message);
    }
    return messages;
  }

  #file(projectId: string, plugin: string, panel: string): string {
    const key = createHash("sha256").update(`${projectId}\0${plugin}\0${panel}`).digest("hex").slice(0, 32);
    return path.join(this.options.directory, key.slice(0, 2), `${key}.json`);
  }

  async #read(file: string): Promise<Thread> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { entries: [] };
      throw cause;
    }
    try {
      const value = JSON.parse(text) as { version?: unknown; entries?: unknown; session?: AgentSession };
      // compat: since beta.5.12, remove from beta.7 and 2026-12-31. Version 1 kept no agent session; it is written back as 2.
      if (value.version === 1 && Array.isArray(value.entries)) return { entries: value.entries as PluginAssistantEntry[] };
      if (value.version === THREAD_VERSION && Array.isArray(value.entries))
        return { entries: value.entries as PluginAssistantEntry[], ...(isSession(value.session) ? { session: value.session } : {}) };
    } catch {
      // Below: it isn't one this version reads.
    }
    throw new PluginAssistantError("This panel's conversation was kept by another version of OhMyGame and can't be read here. Clear it to start a new one.", 409);
  }

  /** Keeps the newest of a conversation within its limits, starting at one of the person's messages. */
  async #write(file: string, plugin: string, panel: string, entries: PluginAssistantEntry[], session?: AgentSession): Promise<void> {
    let start = Math.max(0, entries.length - PLUGIN_ASSISTANT_LIMITS.entries);
    const size = (entry: PluginAssistantEntry) => entry.text.length + (entry.role === "assistant" ? (entry.tools ?? []).reduce((sum, tool) => sum + tool.result.length + JSON.stringify(tool.input ?? null).length, 0) : 0);
    let chars = entries.slice(start).reduce((sum, entry) => sum + size(entry), 0);
    while (start < entries.length - 1 && (chars > PLUGIN_ASSISTANT_LIMITS.chars || entries[start]!.role !== "user")) chars -= size(entries[start++]!);
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    const written = entries.slice(start);
    // The session matches the conversation as written; a later run that finds it changed starts again.
    await writeFile(temporary, JSON.stringify({ version: THREAD_VERSION, plugin, panel, entries: written, ...(session ? { session: { ...session, entries: written.length } } : {}) }));
    await rename(temporary, file);
  }
}

function isSession(value: unknown): value is AgentSession {
  if (!value || typeof value !== "object") return false;
  const session = value as Record<string, unknown>;
  return ["runtime", "model", "id", "setup"].every((key) => typeof session[key] === "string") && typeof session.entries === "number";
}

const PAST_STEPS = "The assistant reached the most steps a run takes.";

/** How many of the latest entries a new agent session is told, and how much of each. */
const TOLD_ENTRIES = 20;
const TOLD_CHARS = 2_000;

/**
 * What an agent starting a panel's conversation is told: the latest entries,
 * each cut short, with the tools used, then what the person said now.
 */
function agentPrompt(entries: readonly PluginAssistantEntry[], text: string): string {
  if (!entries.length) return text;
  const short = (value: string) => value.length > TOLD_CHARS ? `${value.slice(0, TOLD_CHARS)}…` : value;
  const lines = entries.slice(-TOLD_ENTRIES).map((entry) => {
    if (entry.role === "user") return `User: ${short(entry.text)}${entry.images ? ` [${entry.images} image${entry.images === 1 ? "" : "s"}, not kept]` : ""}`;
    const tools = (entry.tools ?? []).map((tool) => `  - used ${tool.name}${tool.error ? " (failed)" : ""}: ${short(tool.result)}`);
    return [`Assistant: ${short(entry.text || NO_ANSWER)}`, ...tools].join("\n");
  });
  return `The conversation in this panel so far:\n\n${lines.join("\n\n")}\n\nAnswer this message:\n\n${text}`;
}

function cut(text: string): string {
  return text.length > PLUGIN_ASSISTANT_LIMITS.resultChars ? `${text.slice(0, PLUGIN_ASSISTANT_LIMITS.resultChars)}\n… (cut at ${PLUGIN_ASSISTANT_LIMITS.resultChars.toLocaleString("en")} characters)` : text;
}
