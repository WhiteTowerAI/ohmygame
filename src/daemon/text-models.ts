import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { RuntimeModel } from "./agent.js";
import type { AgentRunRequest, AgentRunResult } from "./agent-runtimes/service.js";
import { isAgentRuntimeId, nativeEffort, type AgentRuntimeId } from "../shared/agent-runtimes.js";
import { findAgentModel } from "../shared/agent-models.js";
import type { AgentModel, AgentModelRef, AgentReasoningLevel, ThreadItemErrorCode } from "../shared/contracts.js";
import { assistantMessageError, fixableModelError, thrownAgentError } from "./agent-errors.js";
import { clampReasoningLevel, supportedReasoningLevels } from "../shared/reasoning.js";
import { normalizeAssistantText } from "./assistant-thinking.js";
import { isOpenRouterModel, withOpenRouterAttribution } from "./openrouter-attribution.js";

// The language models OhMyGame's features outside conversations answer with:
// canvas text, project names, game ideas and plugins' models. A Pi model
// answers through Pi; a coding agent's answers as a sealed turn, with none of
// its own tools (`AgentRuntimeService.run`).

/** A model that can answer outside a conversation. */
export type TextModel = {
  ref: AgentModelRef;
  name: string;
  providerName: string;
  /** Whether it reads images. */
  images: boolean;
} & ({ kind: "pi"; model: RuntimeModel } | { kind: "agent"; model: AgentModel });

export interface TextMessage {
  role: "user" | "assistant";
  text: string;
  /** Images after the text, each after its label when it has one. */
  images?: Array<{ data: string; mimeType: string; label?: string }>;
}

export interface TextAnswerRequest {
  system: string;
  messages: TextMessage[];
  /** Room for the answer. A coding agent sets its own. */
  maxTokens: number;
  /** Extra room a Pi model that thinks gets, so its answer isn't cut to nothing. */
  thinkingTokens?: number;
  /** Pi's reasoning level; "off", or the lowest the model has, when unset. */
  reasoningLevel?: AgentReasoningLevel;
  /** A coding agent's own effort; its default one when unset. */
  nativeReasoningLevel?: string;
  signal?: AbortSignal;
  /** The answer so far, each time it grows. */
  onText?(text: string): void;
}

export interface TextAnswer {
  text: string;
  /** `stop` and `length` answered; `error` says why in `errorMessage`. */
  stopReason: "stop" | "length" | "error" | "aborted";
  errorMessage?: string;
  /** The failure's kind, as chat classifies it, when the person can fix it. */
  errorCode?: ThreadItemErrorCode;
  usage: { input: number; output: number };
}

export interface TextModelsOptions {
  runtime(): Promise<ModelRuntime>;
  /** The Pi models the person turned on, set up and shows. */
  piModels(runtime: ModelRuntime): Promise<RuntimeModel[]>;
  /** Pi's default model for the app. */
  piDefault(): AgentModelRef | undefined;
  /** The default model a project sets in its own settings, if it does. */
  projectDefault(workspacePath: string): AgentModelRef | undefined;
  agents: {
    /** The models agents list in time; one still loading is missing. */
    models(): Promise<{ models: AgentModel[] }>;
    /** One agent's model, waiting for its catalog as a conversation does. */
    model(ref: AgentModelRef): Promise<AgentModel | undefined>;
    run(request: AgentRunRequest): Promise<AgentRunResult>;
    /** The default model the person chose among coding agents' models, if they did. */
    defaultModel(): { model: AgentModelRef; nativeReasoningLevel?: string } | undefined;
  };
}

/** Agents whose models read images in a sealed turn. */
const IMAGE_AGENTS = new Set<AgentRuntimeId>(["claude-code-cli", "codex-cli"]);

export class TextModels {
  constructor(private readonly options: TextModelsOptions) {}

  /** Pi's model runtime, for callers that run a Pi loop themselves. */
  runtime(): Promise<ModelRuntime> {
    return this.options.runtime();
  }

  /** Pi's models, then the coding agents' that can answer sealed. */
  async list(): Promise<TextModel[]> {
    const runtime = await this.options.runtime();
    const [pi, agents] = await Promise.all([
      this.options.piModels(runtime),
      this.options.agents.models().then((result) => result.models.filter((model) => model.standalone), () => []),
    ]);
    return [
      ...pi.map((model): TextModel => ({
        kind: "pi",
        model,
        ref: { provider: model.provider, id: model.id },
        name: model.name,
        providerName: runtime.getProvider(model.provider)?.name ?? model.provider,
        images: model.input.includes("image"),
      })),
      ...agents.map(agentTextModel),
    ];
  }

  /**
   * The default model, as conversations choose it: the project's own, then
   * the app's (a coding agent's when the person chose one, else Pi's), then
   * the first one listed.
   */
  default(models: readonly TextModel[], workspacePath?: string): TextModel | undefined {
    const appPi = this.options.piDefault();
    const own = workspacePath ? this.options.projectDefault(workspacePath) : undefined;
    const refs = models.map((model) => model.ref);
    const pick = (ref: AgentModelRef | undefined) => {
      const found = findAgentModel(refs, ref);
      return found && models[refs.indexOf(found)];
    };
    return pick(own) ?? pick(this.options.agents.defaultModel()?.model) ?? pick(appPi) ?? models[0];
  }

  /** The model a request names, or the default; undefined when it isn't one of these. */
  async choose(wanted: AgentModelRef | undefined, workspacePath?: string): Promise<TextModel | undefined> {
    const models = await this.list();
    // An agent whose catalog is still loading is waited for, as a conversation waits.
    const awaited = wanted ?? this.options.agents.defaultModel()?.model;
    if (awaited && isAgentRuntimeId(awaited.provider) && !findAgentModel(models.map((model) => model.ref), awaited)) {
      const model = await this.options.agents.model(awaited).catch(() => undefined);
      if (model?.standalone) models.push(agentTextModel(model));
    }
    return wanted ? models.find((model) => sameRef(model.ref, wanted)) : this.default(models, workspacePath);
  }

  /**
   * One sealed turn of a coding agent's model with tools, for a caller that
   * acts rather than answers, with the effort the chat default chose for it.
   * Failures throw.
   */
  act(model: AgentModel, request: Omit<AgentRunRequest, "runtime" | "model" | "reasoningLevel">): Promise<AgentRunResult> {
    const defaults = this.options.agents.defaultModel();
    const effort = nativeEffort(model, undefined, defaults && sameRef(defaults.model, model) ? defaults.nativeReasoningLevel : undefined);
    return this.options.agents.run({ ...request, runtime: model.provider as AgentRuntimeId, model: model.id, ...(effort ? { reasoningLevel: effort } : {}) });
  }

  /** One answer. Failures come back as an `error` stop reason, never thrown. */
  async answer(model: TextModel, request: TextAnswerRequest): Promise<TextAnswer> {
    return model.kind === "pi" ? this.#pi(model.model, request) : this.#agent(model.model, request);
  }

  async #pi(model: RuntimeModel, request: TextAnswerRequest): Promise<TextAnswer> {
    const runtime = await this.options.runtime();
    const reasoning = clampReasoningLevel(request.reasoningLevel ?? "off", supportedReasoningLevels(model));
    const context = {
      systemPrompt: request.system,
      messages: request.messages.map((message) => piMessage(model, message)),
    } as Parameters<ModelRuntime["completeSimple"]>[1];
    const options = {
      maxTokens: Math.min(model.maxTokens, request.maxTokens + (reasoning === "off" ? 0 : request.thinkingTokens ?? 0)),
      maxRetries: 0,
      ...(request.signal ? { signal: request.signal } : {}),
      ...modelOptions(model, reasoning),
    };
    const blocks = new Map<number, string>();
    const partial = () => normalizeAssistantText([...blocks.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join("")).trim();
    try {
      let response: Awaited<ReturnType<ModelRuntime["completeSimple"]>> | undefined;
      if (request.onText) {
        for await (const event of runtime.streamSimple(model, context, options)) {
          // Keep streamed text when the provider's final error drops its content.
          if (event.type === "text_delta") blocks.set(event.contentIndex, (blocks.get(event.contentIndex) ?? "") + event.delta);
          if (event.type === "text_end") blocks.set(event.contentIndex, event.content);
          if (event.type === "text_delta" || event.type === "text_end") request.onText(partial());
          if (event.type === "done") response = event.message;
          if (event.type === "error") response = event.error;
          if (response) break;
        }
        if (!response) return { text: partial(), stopReason: "error", errorMessage: "The model connection ended before the answer was complete. Try again.", usage: { input: 0, output: 0 } };
      } else response = await runtime.completeSimple(model, context, options);
      const text = responseText(response) || partial();
      const stopReason = response.stopReason === "stop" || response.stopReason === "length" || response.stopReason === "aborted" ? response.stopReason : "error";
      // The provider's own diagnostics say more than its message.
      const errorCode = stopReason === "error" ? fixableModelError(assistantMessageError(response)) : undefined;
      return {
        text,
        stopReason,
        ...(response.errorMessage?.trim() ? { errorMessage: response.errorMessage.trim() } : {}),
        ...(errorCode ? { errorCode } : {}),
        usage: { input: response.usage?.input ?? 0, output: response.usage?.output ?? 0 },
      };
    } catch (cause) {
      return failure(partial(), request.signal, cause);
    }
  }

  async #agent(model: AgentModel, request: TextAnswerRequest): Promise<TextAnswer> {
    const defaults = this.options.agents.defaultModel();
    const effort = nativeEffort(model, request.nativeReasoningLevel, defaults && sameRef(defaults.model, model) ? defaults.nativeReasoningLevel : undefined);
    const images = agentImages(request.messages);
    let text = "";
    try {
      const result = await this.options.agents.run({
        runtime: model.provider as AgentRuntimeId,
        model: model.id,
        ...(effort ? { reasoningLevel: effort } : {}),
        instructions: request.system,
        prompt: agentPrompt(request.messages),
        ...(images.length ? { images: images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })) } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        onText: (answer) => {
          text = answer;
          request.onText?.(normalizeAssistantText(answer).trim());
        },
      });
      return {
        text: normalizeAssistantText(result.text).trim(),
        stopReason: result.stopReason,
        usage: { input: result.usage?.input ?? 0, output: result.usage?.output ?? 0 },
      };
    } catch (cause) {
      return failure(normalizeAssistantText(text).trim(), request.signal, cause);
    }
  }
}

function failure(text: string, signal: AbortSignal | undefined, cause: unknown): TextAnswer {
  return signal?.aborted
    ? { text, stopReason: "aborted", usage: { input: 0, output: 0 } }
    : { text, stopReason: "error", errorMessage: cause instanceof Error && cause.message ? cause.message : String(cause), ...withCode(fixableModelError(thrownAgentError(cause))), usage: { input: 0, output: 0 } };
}

function withCode(errorCode: ThreadItemErrorCode | undefined): { errorCode?: ThreadItemErrorCode } {
  return errorCode ? { errorCode } : {};
}

/**
 * A conversation as one prompt, for an agent that takes a single message:
 * earlier turns as a transcript, then the last message.
 */
function agentTextModel(model: AgentModel): TextModel {
  return {
    kind: "agent",
    model,
    ref: { provider: model.provider, id: model.id },
    name: model.name,
    providerName: model.providerName,
    images: IMAGE_AGENTS.has(model.provider as AgentRuntimeId),
  };
}

/** Every user message's images, in order, as one turn takes them. */
function agentImages(messages: readonly TextMessage[]): NonNullable<TextMessage["images"]> {
  return messages.flatMap((message) => message.role === "user" ? message.images ?? [] : []);
}

/** The conversation as one prompt; each message names the images it came with. */
function agentPrompt(messages: readonly TextMessage[]): string {
  const last = messages.at(-1);
  if (!last) return "";
  let count = 0;
  const body = (message: TextMessage) => message.role === "user" && message.images?.length
    ? `${message.text}\n\nAttached images: ${message.images.map((image) => `image ${++count}${image.label ? ` (${image.label})` : ""}`).join("; ")}.`
    : message.text;
  if (messages.length === 1 && last.role === "user") return body(last);
  const transcript = messages.slice(0, last.role === "user" ? -1 : undefined)
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${body(message)}`)
    .join("\n\n");
  const text = body(last);
  return last.role === "user"
    ? `The conversation so far:\n\n${transcript}\n\nAnswer this message:\n\n${text}`
    : `The conversation so far:\n\n${transcript}\n\nContinue the assistant's last message.`;
}

type PiMessage = Parameters<ModelRuntime["completeSimple"]>[1]["messages"][number];

/** A message as the model runtime takes it. */
export function piMessage(model: RuntimeModel, message: TextMessage): PiMessage {
  if (message.role === "assistant")
    return {
      role: "assistant",
      content: [{ type: "text", text: message.text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    } as PiMessage;
  const content = message.images?.length
    ? [...(message.text ? [{ type: "text" as const, text: message.text }] : []), ...message.images.flatMap((image) => [
        ...(image.label ? [{ type: "text" as const, text: image.label }] : []),
        { type: "image" as const, data: image.data, mimeType: image.mimeType },
      ])]
    : message.text;
  return { role: "user", content, timestamp: Date.now() } as PiMessage;
}

export function responseText(response: Awaited<ReturnType<ModelRuntime["completeSimple"]>>): string {
  return normalizeAssistantText(response.content.filter((content) => content.type === "text").map((content) => content.text).join("")).trim();
}

export function modelOptions(model: RuntimeModel, reasoningLevel?: AgentReasoningLevel) {
  return {
    ...(reasoningLevel && reasoningLevel !== "off" ? { reasoning: reasoningLevel } : {}),
    ...(isOpenRouterModel(model) ? { transformHeaders: (headers: Record<string, string | null>) => withOpenRouterAttribution(stringHeaders(headers)) } : {}),
  };
}

function stringHeaders(headers: Record<string, string | null>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function sameRef(a: AgentModelRef, b: AgentModelRef): boolean {
  return a.provider === b.provider && a.id === b.id;
}

