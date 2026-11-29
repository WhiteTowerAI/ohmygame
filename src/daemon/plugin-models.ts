import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { RuntimeModel } from "./agent.js";
import { clampReasoningLevel, supportedReasoningLevels } from "../shared/reasoning.js";
import { PLUGIN_MODEL_LIMITS, type PluginModelInfo, type PluginModelRequest, type PluginModelResult } from "../shared/plugin-models.js";
import { isAgentRuntimeId } from "../shared/agent-runtimes.js";
import { modelOptions, piMessage, type TextModel, type TextModels } from "./text-models.js";
import { PluginLimits } from "./plugin-limits.js";

// Plugins asking the person's models (`capabilities.models`), from a page or
// native code: Pi's, and the coding agents' that answer sealed. Each request
// runs on the person's providers and counts toward their use, so a plugin
// gets a few at a time, and each one is written in its log with what it used.

/** Room a model that can't stop thinking gets besides what the plugin asked for. */
const THINKING_TOKENS = 4_096;

export class PluginModelError extends Error {
  constructor(message: string, readonly statusCode: 400 | 409 | 429 | 502 | 504) {
    super(message);
  }
}

export interface PluginModelsOptions {
  models: TextModels;
  /** Writes a line in the plugin's log. */
  log(plugin: string, text: string): void;
  now?(): number;
}

export class PluginModels {
  readonly #limits: PluginLimits;

  constructor(private readonly options: PluginModelsOptions) {
    this.#limits = new PluginLimits({ concurrent: PLUGIN_MODEL_LIMITS.concurrent, perMinute: PLUGIN_MODEL_LIMITS.perMinute, ...(options.now ? { now: options.now } : {}) });
  }

  async list(workspacePath?: string): Promise<PluginModelInfo[]> {
    const models = await this.options.models.list();
    const chosen = this.options.models.default(models, workspacePath);
    return models.map((model) => ({
      provider: model.ref.provider,
      id: model.ref.id,
      name: model.name,
      images: model.images,
      ...(model === chosen ? { default: true as const } : {}),
    }));
  }

  async complete(plugin: string, workspacePath: string | undefined, request: PluginModelRequest, signal?: AbortSignal): Promise<PluginModelResult> {
    const model = await this.choose(workspacePath, request.model);
    if (request.messages.some((message) => message.images?.length) && !model.images)
      throw new PluginModelError(`${model.name} doesn't read images. Pick a model from models.list whose images is true.`, 400);
    const system = [request.system, request.json ? "Answer with JSON only, without code fences or commentary." : undefined].filter(Boolean).join("\n\n");
    const response = await this.#counted(plugin, model.ref, signal, (stop) => this.options.models.answer(model, {
      system,
      messages: request.messages.map((message) => ({ role: message.role, text: message.text, ...(message.role === "user" && message.images?.length ? { images: message.images.map((image) => ({ data: image.data, mimeType: image.type })) } : {}) })),
      // A coding agent sets its own limit; maxTokens applies to Pi's models.
      maxTokens: request.maxTokens ?? PLUGIN_MODEL_LIMITS.defaultMaxTokens,
      thinkingTokens: THINKING_TOKENS,
      signal: stop,
    }).then((answer) => {
      if (answer.stopReason === "aborted") throw new Error("aborted");
      return answer;
    }), (answer) => answer);
    if (response.stopReason !== "stop" && response.stopReason !== "length")
      throw new PluginModelError(response.errorMessage || "The model couldn't answer. Try again or pick another model.", 502);
    const result: PluginModelResult = { text: response.text, model: model.ref, usage: response.usage, stopReason: response.stopReason };
    if (!request.json) return result;
    try {
      return { ...result, json: JSON.parse(response.text.replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i, "$1")) };
    } catch {
      throw new PluginModelError(response.stopReason === "length" ? "The answer stopped at maxTokens before its JSON was complete" : "The model's answer isn't JSON", 502);
    }
  }

  /** The model a request names, or the default one; refused when it isn't one the person set up. */
  async choose(workspacePath: string | undefined, wanted?: { provider: string; id: string }): Promise<TextModel> {
    const model = await this.options.models.choose(wanted, workspacePath);
    if (!model) throw new PluginModelError(wanted ? "That model isn't one the person set up. Pick one from models.list." : "No language model is set up. Ask the person to choose one in Settings.", 409);
    return model;
  }

  /**
   * A Pi model for the panel assistant, whose loop calls Pi itself: the one
   * named, or the default among Pi's, also for a coding agent's model, which
   * an assistant may pick as `models.list`'s default.
   * TODO(#1204 PR 4): remove when the assistant also runs on coding agents.
   */
  async choosePi(workspacePath: string | undefined, wanted?: { provider: string; id: string }): Promise<{ runtime: ModelRuntime; model: RuntimeModel }> {
    const models = await this.options.models.list();
    const pi = models.filter((model): model is Extract<TextModel, { kind: "pi" }> => model.kind === "pi");
    const named = wanted && models.find((model) => model.ref.provider === wanted.provider && model.ref.id === wanted.id);
    // An agent's model may also be missing from the list while its catalog loads.
    const agent = named ? named.kind === "agent" : wanted !== undefined && isAgentRuntimeId(wanted.provider);
    const model = named?.kind === "pi" ? named : agent || !wanted ? this.options.models.default(pi, workspacePath) : undefined;
    if (!model || model.kind !== "pi") throw new PluginModelError(agent
      ? "The assistant can't use coding agents yet. Ask the person to connect a language model in Settings."
      : wanted ? "That model isn't one the person set up. Pick one from models.list." : "No language model is set up. Ask the person to choose one in Settings.", 409);
    return { runtime: await this.options.models.runtime(), model: model.model };
  }

  /**
   * One request to a provider for a plugin, which counts toward its limits
   * and is written in its log. The answer stopped for a reason a caller
   * reads (`stop`, `length` or `toolUse`, or `error` with why); a request
   * that timed out or was stopped fails.
   */
  async ask(plugin: string, runtime: ModelRuntime, model: RuntimeModel, context: Parameters<ModelRuntime["completeSimple"]>[1], maxTokens: number | undefined, signal?: AbortSignal): Promise<Awaited<ReturnType<ModelRuntime["completeSimple"]>>> {
    const reasoning = clampReasoningLevel("off", supportedReasoningLevels(model));
    return this.#counted(plugin, model, signal, async (stop) => {
      const response = await runtime.completeSimple(model, context, {
        // A model that always thinks gets room for it, so its answer isn't cut to nothing.
        maxTokens: Math.min(model.maxTokens, (maxTokens ?? PLUGIN_MODEL_LIMITS.defaultMaxTokens) + (reasoning === "off" ? 0 : THINKING_TOKENS)),
        maxRetries: 0,
        signal: stop,
        ...modelOptions(model, reasoning),
      });
      if (response.stopReason === "aborted") throw new Error("aborted");
      return response;
    }, (response) => ({ stopReason: response.stopReason, usage: { input: response.usage?.input ?? 0, output: response.usage?.output ?? 0 } }));
  }

  /**
   * Runs one request for a plugin: it counts toward the plugin's limits and is
   * written in its log. One that timed out or was stopped fails.
   */
  async #counted<T>(plugin: string, model: { provider: string; id: string }, signal: AbortSignal | undefined, work: (stop: AbortSignal) => Promise<T>, summary: (result: T) => { stopReason: string; usage: { input: number; output: number } }): Promise<T> {
    // Only a request that reaches a provider counts toward the limits.
    const release = this.#take(plugin);
    try {
      const timeout = AbortSignal.timeout(PLUGIN_MODEL_LIMITS.timeoutMs);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let result: T;
      try {
        result = await work(stop);
      } catch (cause) {
        // A provider that throws rather than answering with a stop reason, such as on abort.
        this.options.log(plugin, `Asked ${model.provider}/${model.id}: failed`);
        if (timeout.aborted) throw new PluginModelError(`The model didn't answer in ${PLUGIN_MODEL_LIMITS.timeoutMs / 1000} seconds`, 504);
        if (signal?.aborted) throw new PluginModelError("Cancelled", 409);
        throw new PluginModelError(cause instanceof Error && cause.message ? cause.message : "The model couldn't answer. Try again or pick another model.", 502);
      }
      const { stopReason, usage } = summary(result);
      this.options.log(plugin, `Asked ${model.provider}/${model.id}: ${usage.input} tokens in, ${usage.output} out${stopReason === "stop" || stopReason === "length" ? "" : ` (${stopReason})`}`);
      if (timeout.aborted) throw new PluginModelError(`The model didn't answer in ${PLUGIN_MODEL_LIMITS.timeoutMs / 1000} seconds`, 504);
      if (signal?.aborted) throw new PluginModelError("Cancelled", 409);
      return result;
    } finally {
      release();
    }
  }

  /** A plugin's message as the model runtime takes it. */
  message(model: RuntimeModel, message: PluginModelRequest["messages"][number]): ReturnType<typeof piMessage> {
    return piMessage(model, { role: message.role, text: message.text, ...(message.role === "user" && message.images?.length ? { images: message.images.map((image) => ({ data: image.data, mimeType: image.type })) } : {}) });
  }

  /** Counts a request toward the plugin's limits, or refuses it. */
  #take(plugin: string): () => void {
    const taken = this.#limits.take(plugin);
    if (taken.ok) return () => taken.release();
    throw new PluginModelError(taken.reached === "concurrent"
      ? `A plugin asks at most ${PLUGIN_MODEL_LIMITS.concurrent} things of a model at once. Wait for one to finish.`
      : `A plugin asks a model at most ${PLUGIN_MODEL_LIMITS.perMinute} times a minute. Wait a moment.`, 429);
  }
}
