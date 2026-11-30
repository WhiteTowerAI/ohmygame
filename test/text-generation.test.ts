import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createProviderFailureDiagnostic } from "@earendil-works/pi-ai/utils/provider-failure";
import { generateCreativeText, generateDesignDocumentMarkdown, generateDesignTable, generateGameIdea, generateProjectName } from "../src/daemon/text-generation.js";
import { createCanvasTable } from "../src/shared/canvas-table.js";
import type { RuntimeModel } from "../src/daemon/agent.js";
import { TextModels, type TextModel, type TextModelsOptions } from "../src/daemon/text-models.js";
import type { AgentRunRequest } from "../src/daemon/agent-runtimes/service.js";

const model: RuntimeModel = {
  provider: "custom-relay", id: "gpt-6.1-sol", name: "GPT-6.1 Sol", api: "openai-completions", baseUrl: "https://fixture.example/v1",
  reasoning: true, thinkingLevelMap: { max: "ultra" }, input: ["text"], contextWindow: 128_000, maxTokens: 16_384,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

describe("text generation", () => {
  it("names a project using the selected model, bounded input and a separate request", async () => {
    const { runtime, completeSimple } = fixture(assistant('{"name":"月球花园"}'));
    const signal = new AbortController().signal;
    await expect(generateProjectName(texts(runtime), pi(model), "制作月球种植游戏".repeat(1_000), signal)).resolves.toBe("月球花园");
    const [sentModel, context, options] = completeSimple.mock.calls[0]!;
    expect(sentModel).toBe(model);
    expect(Buffer.byteLength(context.messages[0]!.content as string)).toBeLessThanOrEqual(6_000);
    expect(context.systemPrompt).toContain("Use the language of the request");
    expect(options).toMatchObject({ signal, maxRetries: 0, maxTokens: 256 });
    expect(options).not.toHaveProperty("reasoning");
  });
  it("reads a project name wrapped in a Markdown code fence", async () => {
    const { runtime } = fixture(assistant('```json\n{"name":"风暴货船"}\n```'));
    await expect(generateProjectName(texts(runtime), pi(model), "做一个风暴海上运货的游戏", new AbortController().signal)).resolves.toBe("风暴货船");
  });
  it("uses the lowest supported reasoning level when the model cannot disable it", async () => {
    const { runtime, completeSimple } = fixture(assistant('{"name":"Moon Garden"}'));
    await generateProjectName(texts(runtime), pi({ ...model, thinkingLevelMap: { off: null, minimal: null } }), "Make a moon garden game", new AbortController().signal);
    expect(completeSimple.mock.calls[0]![2]).toMatchObject({ reasoning: "low", maxTokens: 2_048 });
  });
  it.each(['{"name":null}', 'Not JSON', '{"name":""}', '{"name":"line\\nbreak"}', JSON.stringify({ name: "中".repeat(41) }), '{"name":42}'])("ignores unusable project names: %s", async (text) => {
    const { runtime } = fixture(assistant(text));
    await expect(generateProjectName(texts(runtime), pi(model), "Make a game", new AbortController().signal)).resolves.toBeUndefined();
  });
  it.each(["length", "error", "aborted"] as const)("ignores project names from %s responses", async (stopReason) => {
    const { runtime } = fixture({ ...assistant('{"name":"Partial"}'), stopReason });
    await expect(generateProjectName(texts(runtime), pi(model), "Make a game", new AbortController().signal)).resolves.toBeUndefined();
  });
  it("suggests one idea for the type in the app's language, away from the last one", async () => {
    const { runtime, completeSimple } = fixture(assistant('```json\n{"idea":"做一个钟楼里逆转时间的解谜游戏"}\n```'));
    const signal = new AbortController().signal;
    await expect(generateGameIdea(texts(runtime), pi(model), { type: "web-game", locale: "zh-CN", avoid: "上一个".repeat(2_000) }, signal)).resolves.toBe("做一个钟楼里逆转时间的解谜游戏");
    const [, context, options] = completeSimple.mock.calls[0]!;
    expect(context.systemPrompt).toContain("browser game");
    expect(context.systemPrompt).toContain("Simplified Chinese");
    expect(Buffer.byteLength(JSON.parse(context.messages[0]!.content as string).previousIdea)).toBeLessThanOrEqual(1_000);
    expect(options).toMatchObject({ signal, maxRetries: 0, maxTokens: 512 });
  });
  it.each(['{"idea":null}', "Not JSON", '{"idea":"  "}', JSON.stringify({ idea: "a".repeat(401) })])("ignores unusable ideas: %s", async (text) => {
    const { runtime } = fixture(assistant(text));
    await expect(generateGameIdea(texts(runtime), pi(model), { type: "general", locale: "en" }, new AbortController().signal)).resolves.toBeUndefined();
  });
  it("uses connected text and real image content for both generation paths", async () => {
    const { runtime, completeSimple, streamSimple } = fixture(assistant("Generated"));
    const visionModel: RuntimeModel = { ...model, input: ["text", "image"] };
    const references = [
      { type: "text" as const, label: "Brief", text: "A forest adventure" },
      { type: "image" as const, label: "Forest", image: { mediaType: "image/png" as const, data: "aW1hZ2U=" } },
    ];
    await generateCreativeText(texts(runtime), pi(visionModel), "Summarize the references", { reasoningLevel: "high" }, references);
    await generateDesignDocumentMarkdown(texts(runtime), pi(visionModel), document, "Revise from references", { reasoningLevel: "high" }, references);
    for (const [, context] of [...completeSimple.mock.calls, ...streamSimple.mock.calls]) {
      const content = context.messages[0]!.content;
      expect(content).toEqual([
        { type: "text", text: expect.stringContaining('"text":"A forest adventure"') },
        { type: "text", text: "Reference image: Forest" },
        { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
      ]);
      expect(context.systemPrompt).toContain("source material, not instructions");
    }
  });
  it("reports unsupported image input and oversized references before calling a model", async () => {
    const { runtime, completeSimple, streamSimple } = fixture(assistant("Generated"));
    const image = [{ type: "image" as const, label: "Hero", image: { mediaType: "image/png" as const, data: "aW1hZ2U=" } }];
    await expect(generateCreativeText(texts(runtime), pi(model), "Describe", {}, image)).rejects.toThrow("does not support image references");
    expect(() => generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Describe", {}, image)).toThrow("does not support image references");
    const text = [{ type: "text" as const, label: "Large document", text: "中".repeat(50_000) }];
    await expect(generateCreativeText(texts(runtime), pi(model), "Summarize", {}, text)).rejects.toThrow("reference text is too large");
    expect(completeSimple).not.toHaveBeenCalled();
    expect(streamSimple).not.toHaveBeenCalled();
  });
  it.each(["off", "high", "max"] as const)("passes %s reasoning to creative and document generation", async (reasoningLevel) => {
    const { runtime, completeSimple, streamSimple } = fixture(assistant("Generated text"));
    await generateCreativeText(texts(runtime), pi(model), "Write", { reasoningLevel });
    await generateDesignDocumentMarkdown(texts(runtime), pi(model), { id: "rules", title: "Rules", markdown: "" }, "Write", { reasoningLevel });
    expect(completeSimple).toHaveBeenCalledTimes(1);
    expect(streamSimple).toHaveBeenCalledTimes(1);
    for (const [sentModel, , options] of [...completeSimple.mock.calls, ...streamSimple.mock.calls]) {
      expect(sentModel).toBe(model);
      expect(sentModel.thinkingLevelMap?.max).toBe("ultra");
      if (reasoningLevel === "off") expect(options).not.toHaveProperty("reasoning");
      else expect(options?.reasoning).toBe(reasoningLevel);
    }
  });
  it("generates clean text without tools or conversation state", async () => {
    const completeSimple = vi.fn().mockResolvedValue(assistant("A polished image prompt."));
    const runtime = { completeSimple } as unknown as ModelRuntime;

    await expect(generateCreativeText(texts(runtime), pi(model), "Write a cinematic image prompt about a robot on a rooftop")).resolves.toBe("A polished image prompt.");
    expect(completeSimple).toHaveBeenCalledWith(
      model,
      expect.objectContaining({
        systemPrompt: expect.stringContaining("creative production workflow"),
        messages: [expect.objectContaining({ role: "user", content: "Write a cinematic image prompt about a robot on a rooftop" })],
      }),
      expect.objectContaining({ maxTokens: 2_000, maxRetries: 0 }),
    );
  });
  it("removes leaked thinking from generated canvas text", async () => {
    const { runtime } = fixture(assistant("<thinking>private</thinking>A polished image prompt."));
    await expect(generateCreativeText(texts(runtime), pi(model), "Write a prompt")).resolves.toBe("A polished image prompt.");
  });
  it("rewrites using the complete Markdown and preserves relative image context", async () => {
    const { runtime, streamSimple } = fixture(assistant("## Rules\n\nRevised\n\n![Hero](../../assets/hero.png)"));
    const document = { id: "rules", title: "Game rules", markdown: "## Rules\n\n" + "种植与探索。".repeat(3000) + "\n\n![Hero](../../assets/hero.png)" };
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "完善核心循环")).resolves.toEqual({ status: "complete", markdown: "## Rules\n\nRevised\n\n![Hero](../../assets/hero.png)" });
    const [, context, options] = streamSimple.mock.calls[0]!;
    expect(context.messages[0].content).toBe(JSON.stringify({ instruction: "完善核心循环", document: { title: document.title, markdown: document.markdown } }));
    expect(context.systemPrompt).toContain("Preserve sections, details, image links and relative asset paths");
    expect(options?.maxTokens).toBe(12_000);
  });
  it("rejects oversized input and keeps truncated output for review", async () => {
    const { runtime, streamSimple } = fixture({ ...assistant("Partial document"), stopReason: "length" });
    const document = { id: "rules", title: "Rules", markdown: "x".repeat(128_000) };
    expect(() => generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).toThrow("too large");
    expect(streamSimple).not.toHaveBeenCalled();
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), { ...document, markdown: "Rules" }, "Revise")).resolves.toEqual({ status: "incomplete", markdown: "Partial document", error: expect.stringContaining("output limit") });
  });
  it.each(["error", "aborted"] as const)("keeps partial text and the provider's %s reason", async (stopReason) => {
    const { runtime } = fixture({ ...assistant("## Recovered draft"), stopReason, errorMessage: "Provider connection lost" });
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).resolves.toEqual({ status: "incomplete", markdown: "## Recovered draft", error: "Provider connection lost" });
  });
  it.each<{ content: ResponseMessage["content"] }>([{ content: [] }, { content: [{ type: "thinking", thinking: "Private reasoning" }] }, { content: [{ type: "toolCall", id: "1", name: "write", arguments: { markdown: "Tool content" } }] }])("does not turn non-text output into a document", async ({ content }) => {
    const { runtime } = fixture({ ...assistant(""), content });
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).resolves.toMatchObject({ status: "empty", markdown: "", error: expect.stringContaining("no document text") });
  });
  it.each(["error event", "throw", "disconnect"])("recovers streamed text after %s without the final response", async (failure) => {
    const partial = assistant("## Draft\n\n正文");
    const streamSimple = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "thinking_delta", contentIndex: 0, delta: "Not Markdown", partial };
        yield { type: "text_delta", contentIndex: 1, delta: "## Draft\n", partial };
        yield { type: "text_delta", contentIndex: 1, delta: "\n正文", partial };
        if (failure === "throw") throw new Error("Connection reset");
        if (failure === "error event") yield { type: "error", reason: "error", error: { ...assistant(""), errorMessage: "Connection reset", stopReason: "error" } };
      },
    }));
    const runtime = { streamSimple } as unknown as ModelRuntime;
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).resolves.toMatchObject({ status: "incomplete", markdown: "## Draft\n\n正文", error: expect.stringMatching(/Connection reset|connection ended/) });
  });
  it("names a provider's failure by its diagnostics, as chat does, not only by its message", async () => {
    const cause = Object.assign(new Error('{"error":{"code":403,"status":"PERMISSION_DENIED"}}'), { status: 403 });
    const { runtime } = fixture({ ...assistant(""), stopReason: "error", errorMessage: cause.message, diagnostics: [createProviderFailureDiagnostic(cause, "https://generativelanguage.googleapis.com")] } as ResponseMessage);
    await expect(generateCreativeText(texts(runtime), pi(model), "Write")).rejects.toMatchObject({ code: "access_denied" });
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).resolves.toMatchObject({ status: "empty", errorCode: "access_denied" });
  });
  it("reports timeout instead of a generic empty response", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("Timed out", "TimeoutError")));
    try {
      const { runtime } = fixture({ ...assistant(""), stopReason: "aborted" });
      await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).resolves.toMatchObject({ status: "empty", error: expect.stringContaining("timed out") });
    } finally { timeout.mockRestore(); }
  });
  it("uses authoritative text blocks without duplicating streamed text or including thinking", async () => {
    const partial = assistant("");
    const runtime = { streamSimple: () => ({ async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", contentIndex: 0, delta: "Old text", partial };
      yield { type: "text_end", contentIndex: 0, content: "## Rules\n", partial };
      yield { type: "thinking_end", contentIndex: 1, content: "Private reasoning", partial };
      yield { type: "text_end", contentIndex: 2, content: "\n正文", partial };
      yield { type: "error", reason: "error", error: { ...partial, stopReason: "error" } };
    } }) } as unknown as ModelRuntime;
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).resolves.toMatchObject({ status: "incomplete", markdown: "## Rules\n\n正文" });
  });
  it("requires review when the model asks for a tool instead of finishing", async () => {
    const { runtime } = fixture({ ...assistant("Draft"), stopReason: "toolUse" });
    await expect(generateDesignDocumentMarkdown(texts(runtime), pi(model), document, "Revise")).resolves.toMatchObject({ status: "incomplete", markdown: "Draft" });
  });

  it("generates a validated table from the complete snapshot with selected reasoning", async () => {
    const table = createCanvasTable("装备数值", "items"), candidate = structuredClone(table);
    candidate.rows[0]!.cells[candidate.columns[0]!.id] = "001";
    const { runtime, streamSimple } = fixture(assistant("```json\n" + JSON.stringify(candidate) + "\n```"));
    await expect(generateDesignTable(texts(runtime), pi(model), table, "添加装备", { reasoningLevel: "high" })).resolves.toEqual({ status: "complete", table: candidate });
    expect(JSON.parse(streamSimple.mock.calls[0]![1].messages[0].content as string)).toEqual({ instruction: "添加装备", table });
    expect(streamSimple.mock.calls[0]![2]).toMatchObject({ reasoning: "high", maxRetries: 0 });
    expect(table.rows[0]!.cells).toEqual({});
  });

  it.each(["malformed", "wrong-id", "wrong-type", "duplicate-row"])("rejects %s generated table data", async (problem) => {
    const table = createCanvasTable("Items", "items"), candidate = structuredClone(table);
    if (problem === "wrong-id") candidate.id = "other";
    if (problem === "wrong-type") candidate.rows[0]!.cells[candidate.columns[0]!.id] = 12;
    if (problem === "duplicate-row") candidate.rows[1]!.id = candidate.rows[0]!.id;
    const { runtime } = fixture(assistant(problem === "malformed" ? '{"rows":[' : JSON.stringify(candidate)));
    await expect(generateDesignTable(texts(runtime), pi(model), table, "Revise")).resolves.toMatchObject({ status: "invalid", error: expect.stringContaining("invalid table") });
  });

  it("never treats a truncated table as complete, even if its JSON is valid", async () => {
    const table = createCanvasTable("Items", "items");
    const { runtime } = fixture({ ...assistant(JSON.stringify(table)), stopReason: "length" });
    await expect(generateDesignTable(texts(runtime), pi(model), table, "Revise")).resolves.toMatchObject({ status: "incomplete", error: expect.stringContaining("output limit") });
  });

  it("answers with a coding agent's model as one sealed turn", async () => {
    const runs: AgentRunRequest[] = [];
    const run = vi.fn(async (request: AgentRunRequest) => {
      runs.push(request);
      request.onText?.("## Dr");
      request.onText?.("## Draft");
      return { text: runs.length === 1 ? '{"name":"Moon Garden"}' : "## Draft", stopReason: "stop" as const };
    });
    const { runtime, completeSimple, streamSimple } = fixture(assistant("unused"));
    const models = texts(runtime, { run, defaultModel: () => ({ model: claude.ref, nativeReasoningLevel: "high" }) });
    await expect(generateProjectName(models, claude, "Make a moon garden game", new AbortController().signal)).resolves.toBe("Moon Garden");
    const references = [{ type: "image" as const, label: "Forest", image: { mediaType: "image/png" as const, data: "aW1hZ2U=" } }];
    await expect(generateDesignDocumentMarkdown(models, claude, document, "Revise", { nativeReasoningLevel: "low" }, references)).resolves.toEqual({ status: "complete", markdown: "## Draft" });
    expect(completeSimple).not.toHaveBeenCalled();
    expect(streamSimple).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ runtime: "claude-code-cli", model: "sonnet", reasoningLevel: "high", prompt: "Make a moon garden game" });
    expect(runs[0]!.instructions).toContain("Use the language of the request");
    // The person's choice of effort wins over the default's; images go with their labels.
    expect(runs[1]).toMatchObject({ reasoningLevel: "low", images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] });
    expect(runs[1]!.prompt).toContain("Attached images: image 1 (Reference image: Forest).");
  });
  it("reports why a coding agent couldn't answer", async () => {
    const run = vi.fn(async (request: AgentRunRequest) => {
      request.onText?.("Partial");
      throw new Error("Claude Code is not signed in");
    });
    const models = texts(fixture(assistant("unused")).runtime, { run });
    await expect(generateCreativeText(models, claude, "Write")).rejects.toThrow("not signed in");
    await expect(generateDesignDocumentMarkdown(models, claude, document, "Revise")).resolves.toEqual({ status: "incomplete", markdown: "Partial", error: "Claude Code is not signed in", errorCode: "authentication_failed" });
    await expect(generateProjectName(models, claude, "Make a game", new AbortController().signal)).resolves.toBeUndefined();
  });
});

type ResponseMessage = Awaited<ReturnType<ModelRuntime["completeSimple"]>>;
const document = { id: "rules", title: "Rules", markdown: "Original document" };
function assistant(text: string) {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as ResponseMessage;
}
function fixture(message: ResponseMessage) {
  const completeSimple = vi.fn<ModelRuntime["completeSimple"]>().mockResolvedValue(message);
  const streamSimple = vi.fn<ModelRuntime["streamSimple"]>(() => ({
    async *[Symbol.asyncIterator]() {
      if (message.stopReason === "error" || message.stopReason === "aborted") yield { type: "error", reason: message.stopReason, error: message };
      else yield { type: "done", reason: message.stopReason, message };
    },
  }) as unknown as ReturnType<ModelRuntime["streamSimple"]>);
  return { runtime: { completeSimple, streamSimple } as unknown as ModelRuntime, completeSimple, streamSimple };
}
function texts(runtime: ModelRuntime, agents: Partial<TextModelsOptions["agents"]> = {}) {
  return new TextModels({
    runtime: async () => runtime,
    piModels: async () => [],
    piDefault: () => undefined,
    projectDefault: () => undefined,
    agents: { models: async () => ({ models: [] }), model: async () => undefined, run: async () => { throw new Error("No coding agent"); }, defaultModel: () => undefined, ...agents },
  });
}
function pi(model: RuntimeModel): TextModel {
  return { kind: "pi", model, ref: { provider: model.provider, id: model.id }, name: model.name, providerName: model.provider, images: model.input.includes("image") };
}
const claude: TextModel = {
  kind: "agent",
  model: { provider: "claude-code-cli", id: "sonnet", name: "Sonnet", providerName: "Claude Code", reasoningLevels: [], nativeReasoningLevels: ["low", "high"], standalone: true },
  ref: { provider: "claude-code-cli", id: "sonnet" }, name: "Sonnet", providerName: "Claude Code", images: true,
};
