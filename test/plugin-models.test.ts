import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/daemon/app.js";
import type { RuntimeModel } from "../src/daemon/agent.js";
import { PluginLimits } from "../src/daemon/plugin-limits.js";
import { PluginModelError, PluginModels } from "../src/daemon/plugin-models.js";
import { TextModels, type TextModelsOptions } from "../src/daemon/text-models.js";
import type { AgentRunRequest } from "../src/daemon/agent-runtimes/service.js";
import { PluginAssistant, PluginAssistantError, type PluginAssistantTool } from "../src/daemon/plugin-assistant.js";
import { PLUGIN_ASSISTANT_LIMITS, readPluginAssistantRequest, type PluginAssistantEvent } from "../src/shared/plugin-assistant.js";
import { PLUGIN_MODEL_LIMITS, readPluginModelRequest } from "../src/shared/plugin-models.js";
import { pluginUiRefusal, readPluginUiRequest } from "../src/shared/plugin-ui-protocol.js";
import type { ProjectState } from "../src/shared/contracts.js";

const model = (id: string, images = false): RuntimeModel => ({
  provider: "openai", id, name: id.toUpperCase(), api: "openai-completions", baseUrl: "https://fixture.example/v1",
  reasoning: false, input: images ? ["text", "image"] : ["text"], contextWindow: 128_000, maxTokens: 4_096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const FAST = model("fast");
const VISION = model("vision", true);

type Response = Awaited<ReturnType<ModelRuntime["completeSimple"]>>;
const answer = (text: string, stopReason: Response["stopReason"] = "stop", extra: Partial<Response> = {}) =>
  ({ role: "assistant", content: [{ type: "text", text }], stopReason, usage: { input: 12, output: 5 }, ...extra }) as unknown as Response;

function service(complete: ModelRuntime["completeSimple"], defaults: { provider: string; id: string } | null = { provider: "openai", id: "vision" }, available = [FAST, VISION], agents: Partial<TextModelsOptions["agents"]> = {}) {
  const completeSimple = vi.fn(complete);
  const logs: string[] = [];
  let now = 0;
  const runtime = { completeSimple, getProvider: () => undefined } as unknown as ModelRuntime;
  const models = new PluginModels({
    models: new TextModels({
      runtime: async () => runtime,
      piModels: async () => available,
      piDefault: () => defaults ?? undefined,
      projectDefault: () => undefined,
      agents: { models: async () => ({ models: [] }), model: async () => undefined, run: async () => { throw new Error("No coding agent"); }, defaultModel: () => undefined, ...agents },
    }),
    log: (plugin, text) => logs.push(`${plugin}: ${text}`),
    now: () => now,
  });
  return { models, completeSimple, logs, advance: (ms: number) => { now += ms; } };
}

const ask = (text: string, extra: Record<string, unknown> = {}) => {
  const read = readPluginModelRequest({ messages: [{ role: "user", text }], ...extra });
  if (!read.ok) throw new Error(read.error);
  return read.request;
};

describe("plugin limits", () => {
  it("counts each plugin's running and recent uses apart, and forgets one that did nothing", () => {
    let now = 0;
    const limits = new PluginLimits({ concurrent: 2, perMinute: 3, now: () => now });
    const take = (plugin = "acme/fx") => limits.take(plugin);
    const first = take();
    const second = take();
    expect(take()).toEqual({ ok: false, reached: "concurrent" });
    expect(take("acme/other").ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("taken");
    first.release();
    second.release({ uncount: true });
    second.release();
    // The first still counts toward the minute, the second doesn't.
    const third = take();
    const fourth = take();
    expect(take()).toEqual({ ok: false, reached: "concurrent" });
    if (third.ok) third.release();
    if (fourth.ok) fourth.release();
    expect(take()).toEqual({ ok: false, reached: "perMinute" });
    now += 60_000;
    expect(take().ok).toBe(true);
  });
});

describe("plugin model requests", () => {
  it("reads only requests a model can take", () => {
    expect(readPluginModelRequest({ system: "Be brief", messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }, { role: "user", text: "more", images: [{ data: "aGk=", type: "image/png" }] }], json: true, maxTokens: 100, model: { provider: "openai", id: "fast" } }))
      .toEqual({ ok: true, request: { system: "Be brief", messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }, { role: "user", text: "more", images: [{ data: "aGk=", type: "image/png" }] }], json: true, maxTokens: 100, model: { provider: "openai", id: "fast" } } });
    for (const [value, error] of [
      [{ messages: [] }, "1 to 40"],
      [{ messages: [{ role: "assistant", text: "hi" }] }, "the last message is the user's"],
      [{ messages: [{ role: "system", text: "hi" }] }, "user or assistant"],
      [{ messages: [{ role: "assistant", text: "x", images: [] }, { role: "user", text: "y" }] }, "has no images"],
      [{ messages: [{ role: "user", text: "x", images: [{ data: "aGk=", type: "image/svg+xml" }] }] }, "image/png"],
      [{ messages: [{ role: "user", text: "x", images: [{ data: "not base64!", type: "image/png" }] }] }, "base64"],
      [{ messages: [{ role: "user", text: "  " }] }, "no text or images"],
      [{ messages: [{ role: "user", text: "x".repeat(PLUGIN_MODEL_LIMITS.textChars + 1) }] }, "200,000"],
      [{ messages: [{ role: "user", text: "x" }], maxTokens: 9_000 }, "maxTokens"],
      [{ messages: [{ role: "user", text: "x" }], model: { provider: "openai" } }, "models.list"],
    ] as const) expect(readPluginModelRequest(value), JSON.stringify(value).slice(0, 80)).toMatchObject({ ok: false, error: expect.stringContaining(error) });
  });

  it("asks the default or chosen model, reads JSON, and logs what each request used", async () => {
    const { models, completeSimple, logs } = service(async () => answer("```json\n{\"burst\":true}\n```"));
    expect(await models.list()).toEqual([
      { provider: "openai", id: "fast", name: "FAST", images: false },
      { provider: "openai", id: "vision", name: "VISION", images: true, default: true },
    ]);
    const result = await models.complete("acme/fx", undefined, ask("A burst", { json: true, system: "Make effects" }));
    expect(result).toEqual({ text: "```json\n{\"burst\":true}\n```", json: { burst: true }, model: { provider: "openai", id: "vision" }, usage: { input: 12, output: 5 }, stopReason: "stop" });
    const [used, context, options] = completeSimple.mock.calls[0]!;
    expect(used).toBe(VISION);
    expect(context.systemPrompt).toContain("Make effects");
    expect(context.systemPrompt).toContain("JSON only");
    expect(options).toMatchObject({ maxTokens: PLUGIN_MODEL_LIMITS.defaultMaxTokens, maxRetries: 0 });
    expect(logs).toEqual(["acme/fx: Asked openai/vision: 12 tokens in, 5 out"]);

    await models.complete("acme/fx", undefined, ask("Look", { model: { provider: "openai", id: "fast" }, maxTokens: 4_000 }));
    expect(completeSimple.mock.calls[1]![0]).toBe(FAST);
    // Without a default it is one of them, the first, as the app's own pickers do.
    const unset = service(async () => answer("x"), null);
    expect((await unset.models.list())[0]).toMatchObject({ id: "fast", default: true });
    await expect(unset.models.complete("acme/fx", undefined, ask("x"))).resolves.toMatchObject({ model: { id: "fast" } });
  });

  it("refuses what it can't answer, and says why the model didn't", async () => {
    const { models } = service(async () => answer("not json"), { provider: "openai", id: "fast" });
    await expect(models.complete("acme/fx", undefined, ask("x", { json: true }))).rejects.toThrow("isn't JSON");
    const imageRequest = readPluginModelRequest({ messages: [{ role: "user", text: "x", images: [{ data: "aGk=", type: "image/png" }] }] });
    if (!imageRequest.ok) throw new Error(imageRequest.error);
    await expect(models.complete("acme/fx", undefined, imageRequest.request)).rejects.toThrow("doesn't read images");
    await expect(models.complete("acme/fx", undefined, ask("x", { model: { provider: "openai", id: "gone" } }))).rejects.toMatchObject({ statusCode: 409 });
    const failing = service(async () => answer("", "error", { errorMessage: "quota exceeded" }));
    await expect(failing.models.complete("acme/fx", undefined, ask("x"))).rejects.toMatchObject({ message: "quota exceeded", statusCode: 502 });
    const none = service(async () => answer("x"), null, []);
    await expect(none.models.complete("acme/fx", undefined, ask("x"))).rejects.toThrow("No language model is set up");
    const throwing = service(async () => { throw new Error("socket hang up"); });
    await expect(throwing.models.complete("acme/fx", undefined, ask("x"))).rejects.toMatchObject({ message: "socket hang up", statusCode: 502 });
    expect(throwing.logs).toEqual(["acme/fx: Asked openai/vision: 0 tokens in, 0 out (error)"]);
  });

  it("lists coding agents' sealed models and asks them as one sealed turn", async () => {
    const sonnet = { provider: "claude-code-cli", id: "sonnet", name: "Sonnet", providerName: "Claude Code", reasoningLevels: [], nativeReasoningLevels: ["high"], standalone: true };
    const conversational = { provider: "agent.acme.gem.plain", id: "fast", name: "Fast", providerName: "Gem", reasoningLevels: [] };
    const runs: AgentRunRequest[] = [];
    const agents = {
      models: async () => ({ models: [sonnet, conversational] }),
      defaultModel: () => ({ model: { provider: "claude-code-cli", id: "sonnet" }, nativeReasoningLevel: "high" }),
      run: async (request: AgentRunRequest) => {
        runs.push(request);
        return { text: '```json\n{"ok":true}\n```', usage: { input: 30, output: 4, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop" as const };
      },
    };
    // Only a CLI: its model is the default, and one that can't be sealed isn't listed.
    const { models, completeSimple, logs } = service(async () => answer("unused"), null, [], agents);
    expect(await models.list()).toEqual([{ provider: "claude-code-cli", id: "sonnet", name: "Sonnet", images: true, default: true }]);
    const read = readPluginModelRequest({ system: "You rate effects.", json: true, maxTokens: 50, messages: [
      { role: "user", text: "Rate these", images: [{ data: "aGk=", type: "image/png" }] }, { role: "assistant", text: "Which one?" }, { role: "user", text: "The fire", images: [{ data: "Ynll", type: "image/jpeg" }] },
    ] });
    if (!read.ok) throw new Error(read.error);
    await expect(models.complete("acme/fx", undefined, read.request)).resolves.toEqual({
      text: '```json\n{"ok":true}\n```', json: { ok: true }, model: { provider: "claude-code-cli", id: "sonnet" }, usage: { input: 30, output: 4 }, stopReason: "stop",
    });
    expect(completeSimple).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ runtime: "claude-code-cli", model: "sonnet", reasoningLevel: "high", images: [{ type: "image", mimeType: "image/png", data: "aGk=" }, { type: "image", mimeType: "image/jpeg", data: "Ynll" }] });
    expect(runs[0]!.instructions).toContain("You rate effects.");
    expect(runs[0]!.instructions).toContain("Answer with JSON only");
    // Images from earlier messages go too, each named where it came.
    expect(runs[0]!.prompt).toContain("User: Rate these\n\nAttached images: image 1.\n\nAssistant: Which one?");
    expect(runs[0]!.prompt).toMatch(/The fire\n\nAttached images: image 2\.$/);
    expect(logs).toEqual(["acme/fx: Asked claude-code-cli/sonnet: 30 tokens in, 4 out"]);
    await expect(models.complete("acme/fx", undefined, ask("x", { model: { provider: "agent.acme.gem.plain", id: "fast" } }))).rejects.toMatchObject({ statusCode: 409 });
    const both = service(async () => answer("unused"), { provider: "openai", id: "vision" }, [FAST, VISION], agents);
    expect((await both.models.list()).find((model) => model.default)).toMatchObject({ provider: "claude-code-cli" });
    await expect(both.models.choose(undefined)).resolves.toMatchObject({ kind: "agent", ref: { provider: "claude-code-cli", id: "sonnet" } });
  });

  it("lets a plugin run a few at a time and so many a minute, and stops one it gives up on", async () => {
    const waiting: Array<() => void> = [];
    const { models, advance } = service((_model, _context, options) => new Promise((resolve) => {
      options?.signal?.addEventListener("abort", () => resolve(answer("", "aborted")), { once: true });
      waiting.push(() => resolve(answer("done")));
    }));
    // Refused before it reaches a model, which doesn't count.
    for (let index = 0; index < 40; index++)
      await expect(models.complete("acme/fx", undefined, ask("x", { model: { provider: "openai", id: "gone" } }))).rejects.toMatchObject({ statusCode: 409 });
    const running = [0, 1, 2].map(() => models.complete("acme/fx", undefined, ask("x")));
    await vi.waitFor(() => expect(waiting).toHaveLength(3));
    await expect(models.complete("acme/fx", undefined, ask("x"))).rejects.toMatchObject({ statusCode: 429 });
    // Another plugin has its own.
    const other = new AbortController();
    const stopped = models.complete("acme/other", undefined, ask("x"), other.signal);
    await vi.waitFor(() => expect(waiting).toHaveLength(4));
    other.abort();
    await expect(stopped).rejects.toMatchObject({ message: "Cancelled" });
    for (const finish of waiting.splice(0, 3)) finish();
    await Promise.all(running);
    // The one given up on already answered.
    waiting.length = 0;
    for (let index = 3; index < PLUGIN_MODEL_LIMITS.perMinute; index++) {
      const call = models.complete("acme/fx", undefined, ask("x"));
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      waiting.shift()!();
      await call;
    }
    await expect(models.complete("acme/fx", undefined, ask("x"))).rejects.toThrow("30 times a minute");
    advance(60_000);
    const later = models.complete("acme/fx", undefined, ask("x"));
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    waiting.shift()!();
    await expect(later).resolves.toMatchObject({ text: "done" });
    expect(PluginModelError).toBeDefined();
  });

  it("needs the models capability for a page's requests, which may carry long text", () => {
    expect(pluginUiRefusal("models.complete", {})).toBe("models.complete needs the models capability");
    expect(pluginUiRefusal("models.list", { models: true })).toBeUndefined();
    const long = readPluginUiRequest({ id: 1, method: "models.complete", params: { messages: [{ role: "user", text: "x".repeat(500_000) }], call: "call-1" } });
    expect(long.ok).toBe(true);
    expect(readPluginUiRequest({ id: 2, method: "models.complete", params: { messages: [{ role: "user", text: "x", images: [{ data: 3 }] }] } })).toMatchObject({ ok: false, error: expect.stringContaining("Blob") });
    expect(readPluginUiRequest({ id: 3, method: "models.cancel", params: {} })).toMatchObject({ ok: false });
  });
});

describe("plugin assistant", () => {
  const directories: string[] = [];
  afterEach(async () => {
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  });
  const calling = (calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>, text = "") =>
    ({ role: "assistant", content: [...(text ? [{ type: "text", text }] : []), ...calls.map((call) => ({ type: "toolCall", ...call }))], stopReason: "toolUse", usage: { input: 10, output: 4 } }) as unknown as Response;
  async function assistant(complete: ModelRuntime["completeSimple"], more: PluginAssistantTool[] = [], agents?: Partial<TextModelsOptions["agents"]>) {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-assistant-"));
    directories.push(directory);
    const { models, completeSimple, logs } = agents ? service(complete, null, [], agents) : service(complete);
    const shown: string[] = [];
    const tools: PluginAssistantTool[] = [{
      name: "show_effect", description: "Shows an effect.", parameters: { type: "object", properties: { id: { type: "string" } } },
      run: async (input) => {
        const { id } = input as { id: string };
        if (id === "missing") throw new Error("No effect named missing");
        shown.push(id);
        return JSON.stringify({ shown: id });
      },
    }, ...more];
    const runner = new PluginAssistant({ directory, models });
    const run = (text: string, signal = new AbortController().signal, panel = "main") => {
      const events: PluginAssistantEvent[] = [];
      const read = readPluginAssistantRequest({ text, system: "You make effects." });
      if (!read.ok) throw new Error(read.error);
      const result = runner.run({ projectId: "p", workspacePath: "/w", plugin: "acme/fx", panel, request: read.request, tools, onEvent: (event) => events.push(event), signal });
      return { result, events };
    };
    return { runner, run, completeSimple, logs, shown, directory };
  }

  it("runs the model with the plugin's tools until it answers, and keeps the conversation for the panel", async () => {
    const replies = [
      calling([{ id: "call-1", name: "show_effect", arguments: { id: "impacts/ricochet" } }], "Showing it."),
      answer("Ricochet is on screen."),
      answer("It bounces twice."),
    ];
    const { runner, run, completeSimple, logs, shown } = await assistant(async () => replies.shift()!);
    const first = run("Show me ricochet");
    await expect(first.result).resolves.toEqual({ text: "Ricochet is on screen.", model: { provider: "openai", id: "vision" }, usage: { input: 22, output: 9 }, steps: 2 });
    expect(shown).toEqual(["impacts/ricochet"]);
    expect(first.events).toEqual([
      { type: "text", text: "Showing it." },
      { type: "tool", id: "call-1", name: "show_effect", input: { id: "impacts/ricochet" } },
      { type: "tool.result", id: "call-1", name: "show_effect", result: JSON.stringify({ shown: "impacts/ricochet" }) },
      { type: "text", text: "Ricochet is on screen." },
    ]);
    // The model is told its job and given the plugin's tools under their own names.
    const [, context] = completeSimple.mock.calls[0]!;
    expect(context.systemPrompt).toBe("You make effects.");
    expect(context.tools?.map((tool) => tool.name)).toEqual(["show_effect"]);
    // The second step reads the tool's answer.
    expect(completeSimple.mock.calls[1]![1].messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "call-1", isError: false });
    expect(logs).toHaveLength(2);

    const history = await runner.history("p", "acme/fx", "main");
    expect(history.map((entry) => [entry.role, entry.text])).toEqual([["user", "Show me ricochet"], ["assistant", "Showing it."], ["assistant", "Ricochet is on screen."]]);
    expect(history[1]).toMatchObject({ tools: [{ id: "call-1", name: "show_effect", input: { id: "impacts/ricochet" } }] });
    // Another panel's conversation is its own.
    expect(await runner.history("p", "acme/fx", "side")).toEqual([]);

    // The next run reads the conversation again, its tools' answers included.
    await run("How many bounces?").result;
    const replayed = completeSimple.mock.calls[2]![1].messages.map((message) => message.role);
    expect(replayed).toEqual(["user", "assistant", "toolResult", "assistant", "user"]);
    await runner.clear("p", "acme/fx", "main");
    expect(await runner.history("p", "acme/fx", "main")).toEqual([]);
  });

  it("tells the model when a tool fails or doesn't exist, and stops after the most steps a run takes", async () => {
    let step = 0;
    const { run, completeSimple } = await assistant(async () => calling([
      { id: `call-${++step}`, name: step === 1 ? "show_effect" : "nothing", arguments: { id: "missing" } },
    ]));
    const { result, events } = run("Loop");
    await expect(result).resolves.toMatchObject({ text: "", steps: PLUGIN_ASSISTANT_LIMITS.steps, stopped: "steps" });
    expect(completeSimple).toHaveBeenCalledTimes(PLUGIN_ASSISTANT_LIMITS.steps);
    expect(events.filter((event) => event.type === "tool.result").slice(0, 2)).toEqual([
      { type: "tool.result", id: "call-1", name: "show_effect", result: "No effect named missing", error: true },
      { type: "tool.result", id: "call-2", name: "nothing", result: "There is no tool named nothing. The tools: show_effect", error: true },
    ]);
  });

  it("runs one at a time in a panel, keeps what a stopped run did, and never writes over a conversation it can't read", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const { runner, run, directory } = await assistant(async (_model, _context, options) => {
      // The first step answers; the second waits until it is stopped.
      if (!release) {
        release = () => {};
        return calling([{ id: "call-1", name: "show_effect", arguments: { id: "trails/smoke" } }]);
      }
      return new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    const running = run("Show smoke", controller.signal);
    await vi.waitFor(() => expect(running.events.some((event) => event.type === "tool.result")).toBe(true));
    await expect(run("Again").result).rejects.toThrow(PluginAssistantError);
    await expect(runner.clear("p", "acme/fx", "main")).rejects.toThrow(/still answering/);
    controller.abort();
    await expect(running.result).rejects.toThrow("Cancelled");
    expect((await runner.history("p", "acme/fx", "main")).map((entry) => entry.role)).toEqual(["user", "assistant"]);

    // A conversation another version kept is left as it is.
    const [folder] = await import("node:fs/promises").then((fs) => fs.readdir(directory));
    const [name] = await import("node:fs/promises").then((fs) => fs.readdir(path.join(directory, folder!)));
    const file = path.join(directory, folder!, name!);
    await writeFile(file, JSON.stringify({ version: 3, entries: [] }));
    await expect(run("Hello").result).rejects.toThrow(/another version of OhMyGame/);
    expect(JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(file, "utf8")))).toEqual({ version: 3, entries: [] });
  });

  it("keeps a tool stopped while it runs with its call, so the next run reads the turns in order", async () => {
    const controller = new AbortController();
    const replies = [
      calling([{ id: "call-1", name: "hold", arguments: {} }, { id: "call-2", name: "show_effect", arguments: { id: "trails/smoke" } }]),
      answer("Stopped there."),
    ];
    const hold: PluginAssistantTool = {
      name: "hold", description: "Waits.", parameters: { type: "object", properties: {} },
      run: (_input, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    };
    const { runner, run, completeSimple, shown } = await assistant(async () => replies.shift()!, [hold]);
    const running = run("Hold on", controller.signal);
    await vi.waitFor(() => expect(running.events.some((event) => event.type === "tool")).toBe(true));
    controller.abort();
    await expect(running.result).rejects.toMatchObject({ message: "Cancelled", statusCode: 409 });
    // The tool after the stopped one never runs.
    expect(shown).toEqual([]);
    const history = await runner.history("p", "acme/fx", "main");
    expect(history.map((entry) => entry.role)).toEqual(["user", "assistant"]);
    expect(history[1]).toMatchObject({ text: "", tools: [{ id: "call-1", name: "hold", result: "Stopped by the person before it finished.", error: true }] });

    await run("Go on").result;
    expect(completeSimple.mock.calls[1]![1].messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
  });

  it("answers for a kept step that said nothing, so two messages of the person's never follow each other", async () => {
    const replies = [answer(""), answer("Here.")];
    const { run, completeSimple } = await assistant(async () => replies.shift()!);
    await run("Hello").result;
    await run("Still there?").result;
    const messages = completeSimple.mock.calls[1]![1].messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[1]).toMatchObject({ content: [{ type: "text", text: "(No answer.)" }] });
  });

  describe("on a coding agent's model", () => {
    const sonnet = { provider: "claude-code-cli", id: "sonnet", name: "Sonnet", providerName: "Claude Code", reasoningLevels: [], standalone: true };
    type Tool = NonNullable<AgentRunRequest["tools"]>[number];
    // As the bridge does: each call is heard, then refused once the turn has stopped.
    const use = async (request: AgentRunRequest, id: string, input: unknown) => {
      request.onToolCall?.("show_effect");
      if (request.signal!.aborted) throw new Error("The turn was cancelled");
      return (request.tools!.find((tool) => tool.name === "show_effect") as Tool).execute(id, input as never, request.signal!, undefined, undefined as never);
    };
    const agentRunner = (turn: (request: AgentRunRequest, index: number) => Promise<Awaited<ReturnType<TextModelsOptions["agents"]["run"]>>>, more: PluginAssistantTool[] = []) => {
      const runs: AgentRunRequest[] = [];
      return assistant(async () => answer("unused"), more, {
        models: async () => ({ models: [sonnet] }),
        run: (request) => { runs.push(request); return turn(request, runs.length - 1); },
      }).then((made) => ({ ...made, runs }));
    };

    it("runs one sealed turn with the plugin's tools, and continues its session in the next run", async () => {
      const { runner, run, runs, logs, shown, completeSimple } = await agentRunner(async (request, index) => {
        if (index === 0) {
          request.onText?.("Showing it.");
          await use(request, "call-1", { id: "impacts/ricochet" });
          request.onText?.("Ricochet");
          request.onText?.("Ricochet is on screen.");
          return { text: "Ricochet is on screen.", usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", nativeSession: "session-1" };
        }
        return { text: "It bounces twice.", stopReason: "stop", nativeSession: "session-1" };
      });
      const first = run("Show me ricochet");
      await expect(first.result).resolves.toEqual({ text: "Ricochet is on screen.", model: { provider: "claude-code-cli", id: "sonnet" }, usage: { input: 30, output: 5 }, steps: 2 });
      expect(completeSimple).not.toHaveBeenCalled();
      expect(shown).toEqual(["impacts/ricochet"]);
      // Each text block is told once, as a Pi model's steps are.
      expect(first.events).toEqual([
        { type: "text", text: "Showing it." },
        { type: "tool", id: "call-1", name: "show_effect", input: { id: "impacts/ricochet" } },
        { type: "tool.result", id: "call-1", name: "show_effect", result: JSON.stringify({ shown: "impacts/ricochet" }) },
        { type: "text", text: "Ricochet is on screen." },
      ]);
      expect(runs[0]).toMatchObject({ runtime: "claude-code-cli", model: "sonnet", instructions: "You make effects.", prompt: "Show me ricochet", keepSession: true });
      expect(runs[0]!.resume).toBeUndefined();
      expect(runs[0]!.tools?.map((tool) => tool.name)).toEqual(["show_effect"]);
      expect(logs).toEqual(["acme/fx: Asked claude-code-cli/sonnet: 30 tokens in, 5 out"]);
      const history = await runner.history("p", "acme/fx", "main");
      expect(history.map((entry) => [entry.role, entry.text])).toEqual([["user", "Show me ricochet"], ["assistant", "Showing it."], ["assistant", "Ricochet is on screen."]]);
      expect(history[1]).toMatchObject({ tools: [{ id: "call-1", name: "show_effect" }] });

      // The next run continues the agent's session with just the new message.
      await expect(run("How many bounces?").result).resolves.toMatchObject({ text: "It bounces twice.", steps: 1 });
      expect(runs[1]).toMatchObject({ resume: "session-1", prompt: "How many bounces?" });
    });

    it("starts again, told the conversation, when its session can't continue or the instructions changed", async () => {
      const { run, runs, runner } = await agentRunner(async (request, index) => {
        if (index === 1) throw new Error("No conversation found with session ID: session-1");
        return { text: `Answer ${index}`, stopReason: "stop", nativeSession: `session-${index + 1}` };
      });
      await run("Show me ricochet").result;
      await expect(run("And smoke?").result).resolves.toMatchObject({ text: "Answer 2" });
      expect(runs[1]).toMatchObject({ resume: "session-1" });
      expect(runs[2]!.resume).toBeUndefined();
      expect(runs[2]!.prompt).toContain("The conversation in this panel so far:\n\nUser: Show me ricochet\n\nAssistant: Answer 0");
      expect(runs[2]!.prompt).toMatch(/Answer this message:\n\nAnd smoke\?$/);
      // Other instructions start a new session too.
      const read = readPluginAssistantRequest({ text: "Once more", system: "You make trails." });
      if (!read.ok) throw new Error(read.error);
      await runner.run({ projectId: "p", workspacePath: "/w", plugin: "acme/fx", panel: "main", request: read.request, tools: [], onEvent: () => {}, signal: new AbortController().signal });
      expect(runs[3]!.resume).toBeUndefined();
      // So do other tools, which an agent keeps as its session began with them.
      await runner.run({ projectId: "p", workspacePath: "/w", plugin: "acme/fx", panel: "main", request: read.request, tools: [], onEvent: () => {}, signal: new AbortController().signal });
      expect(runs[4]).toMatchObject({ resume: "session-4" });
      await run("With the tools again").result;
      expect(runs[5]!.resume).toBeUndefined();
    });

    it("stops the turn at the call past the most steps a run takes, and keeps what it did", async () => {
      const { run, runner, shown } = await agentRunner(async (request) => {
        for (let call = 1; !request.signal!.aborted; call++) await use(request, `call-${call}`, { id: `effect-${call}` }).catch(() => {});
        return { text: "", stopReason: "aborted" };
      });
      await expect(run("Loop").result).resolves.toMatchObject({ steps: PLUGIN_ASSISTANT_LIMITS.steps, stopped: "steps" });
      expect(shown).toHaveLength(PLUGIN_ASSISTANT_LIMITS.steps);
      const history = await runner.history("p", "acme/fx", "main");
      expect(history.at(-1)).toMatchObject({ role: "assistant", tools: expect.arrayContaining([expect.objectContaining({ id: "call-8" })]) });
    });

    it("counts a call refused for its arguments as a step", async () => {
      const { run, shown } = await agentRunner(async (request) => {
        while (!request.signal!.aborted) request.onToolCall?.("show_effect");
        return { text: "", stopReason: "aborted" };
      });
      await expect(run("Loop").result).resolves.toMatchObject({ steps: PLUGIN_ASSISTANT_LIMITS.steps, stopped: "steps" });
      expect(shown).toEqual([]);
    });

    it("keeps a tool the turn ended before, once it settles", async () => {
      const controller = new AbortController();
      let finish!: () => void;
      const slow: PluginAssistantTool = { name: "bake_effect", description: "Bakes an effect.", parameters: { type: "object", properties: {} }, run: () => new Promise((resolve) => (finish = () => resolve("baked"))) };
      const { run, runner } = await agentRunner(async (request) => {
        void (request.tools!.find((tool) => tool.name === "bake_effect") as Tool).execute("call-1", {} as never, request.signal!, undefined, undefined as never).catch(() => {});
        controller.abort();
        setTimeout(() => finish(), 20);
        return { text: "", stopReason: "aborted" };
      }, [slow]);
      await expect(run("Bake it", controller.signal).result).rejects.toThrow("Cancelled");
      expect((await runner.history("p", "acme/fx", "main")).at(-1)).toMatchObject({ tools: [{ id: "call-1", name: "bake_effect", result: "baked" }] });
    });

    it("fails a stopped run as a Pi model's does, keeping the tools it used", async () => {
      const controller = new AbortController();
      const { run, runner } = await agentRunner(async (request) => {
        await use(request, "call-1", { id: "trails/smoke" });
        controller.abort();
        return { text: "", stopReason: "aborted" };
      });
      await expect(run("Show smoke", controller.signal).result).rejects.toThrow("Cancelled");
      expect((await runner.history("p", "acme/fx", "main")).map((entry) => entry.role)).toEqual(["user", "assistant"]);
    });

    it("reads a conversation an earlier version kept, and keeps it in the current one", async () => {
      const { run, runner, directory } = await agentRunner(async () => ({ text: "Hello again", stopReason: "stop", nativeSession: "session-1" }));
      await run("Hi").result;
      const [folder] = await import("node:fs/promises").then((fs) => fs.readdir(directory));
      const [name] = await import("node:fs/promises").then((fs) => fs.readdir(path.join(directory, folder!)));
      const file = path.join(directory, folder!, name!);
      const entries = [{ role: "user", text: "Earlier", at: "2026-11-01T00:00:00.000Z" }, { role: "assistant", text: "Sure", at: "2026-11-01T00:00:01.000Z" }];
      await writeFile(file, JSON.stringify({ version: 1, plugin: "acme/fx", panel: "main", entries }));
      expect(await runner.history("p", "acme/fx", "main")).toEqual(entries);
      await run("And now?").result;
      const written = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(file, "utf8")));
      expect(written).toMatchObject({ version: 2, session: { runtime: "claude-code-cli", model: "sonnet", id: "session-1", entries: 4 } });
      expect(written.entries).toHaveLength(4);
    });
  });

  it("reads only requests a run can take", () => {
    expect(readPluginAssistantRequest({ text: "hi", images: [{ data: "aGk=", type: "image/png" }], maxTokens: 50 })).toEqual({ ok: true, request: { text: "hi", images: [{ data: "aGk=", type: "image/png" }], maxTokens: 50 } });
    expect(readPluginAssistantRequest({ text: "" })).toMatchObject({ ok: false });
    expect(readPluginAssistantRequest({ text: "hi", messages: [] })).toEqual({ ok: false, error: "An assistant request has no messages" });
    expect(readPluginUiRequest({ id: 1, method: "assistant.run", params: { text: "hi" } })).toMatchObject({ ok: false, error: expect.stringMatching(/call/) });
    expect(readPluginUiRequest({ id: 1, method: "assistant.run", params: { text: "hi", call: "c-1" } })).toMatchObject({ ok: true });
    expect(pluginUiRefusal("assistant.run", {})).toBeDefined();
    expect(pluginUiRefusal("assistant.history", { models: true })).toBeUndefined();
  });
});

describe("plugin model routes", () => {
  const directories: string[] = [];
  const apps: ReturnType<typeof createApp>[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  });

  async function setup(capabilities: Record<string, unknown>) {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-models-"));
    const source = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-models-source-"));
    directories.push(dataDirectory, source);
    const completeSimple = vi.fn<ModelRuntime["completeSimple"]>().mockResolvedValue(answer("A spark"));
    const runtime = {
      getAvailable: async () => [FAST],
      getModels: () => [FAST],
      getProvider: () => ({ name: "OpenAI" }),
      hasConfiguredAuth: () => true,
      completeSimple,
      refresh: async () => {},
    } as unknown as ModelRuntime;
    const app = createApp({ dataDirectory, createModelRuntime: async () => runtime });
    apps.push(app);
    await app.ready();
    await mkdir(path.join(source, ".ohmygame-plugin"), { recursive: true });
    await mkdir(path.join(source, "ui"), { recursive: true });
    await writeFile(path.join(source, "ui/panel.html"), "<p>panel</p>");
    await writeFile(path.join(source, "ui/icon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
    await writeFile(path.join(source, ".ohmygame-plugin/plugin.json"), JSON.stringify({
      id: "acme/fx", version: "1.0.0", engines: { "ohmygame-api": "^2.35.0" }, displayName: "Effects", description: "Makes effects.", icon: "./ui/icon.svg",
      capabilities,
      contributes: { panels: [{ id: "main", title: "Main", area: "right", entry: "./ui/panel.html" }] },
    }));
    const payload = { source: { type: "directory", path: source } };
    const inspected = await app.inject({ method: "POST", url: "/plugin-sources/inspect", payload });
    expect(inspected.statusCode, inspected.body).toBe(200);
    const added = await app.inject({ method: "POST", url: "/plugin-sources/install", payload: { ...payload, digest: inspected.json().digest } });
    expect(added.statusCode, added.body).toBe(201);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: { name: "Effects" } })).json<ProjectState>();
    const on = await app.inject({ method: "PUT", url: `/projects/${project.id}/plugins/acme/fx`, payload: { on: true, version: "1.0.0" } });
    expect(on.statusCode, on.body).toBe(204);
    return { app, base: `/projects/${project.id}/plugin-models/acme/fx`, completeSimple };
  }

  it("lists and asks the person's models for a page that asks for them, writing what it used in the plugin's log", async () => {
    const { app, base, completeSimple } = await setup({ models: true });
    const listed = await app.inject({ method: "GET", url: base });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toEqual({ models: [{ provider: "openai", id: "fast", name: "FAST", images: false, default: true }] });
    const asked = await app.inject({ method: "POST", url: `${base}/complete`, payload: { messages: [{ role: "user", text: "A spark" }], model: { provider: "openai", id: "fast" } } });
    expect(asked.statusCode, asked.body).toBe(200);
    expect(asked.json()).toMatchObject({ text: "A spark", usage: { input: 12, output: 5 } });
    expect(completeSimple).toHaveBeenCalledTimes(1);
    // It writes nothing, so it never waits for the workspace or fails for an old version of it.
    const stale = await app.inject({ method: "POST", url: `${base}/complete`, headers: { "x-workspace-version": "stale" }, payload: { messages: [{ role: "user", text: "x" }] } });
    expect(stale.statusCode, stale.body).toBe(200);
    // Without a default model set up, the first one answers.
    expect((await app.inject({ method: "POST", url: `${base}/complete`, payload: { messages: [{ role: "user", text: "x" }] } })).json()).toMatchObject({ model: { provider: "openai", id: "fast" } });
    expect((await app.inject({ method: "POST", url: `${base}/complete`, payload: { messages: [] } })).statusCode).toBe(400);
    const log = (await app.inject({ method: "GET", url: "/plugin-store/acme/fx/log" })).json<{ entries: Array<{ text: string }> }>();
    expect(log.entries.filter((entry) => entry.text === "Asked openai/fast: 12 tokens in, 5 out")).toHaveLength(3);
  });

  it("refuses a plugin that didn't ask for models", async () => {
    const { app, base, completeSimple } = await setup({ composer: true });
    expect((await app.inject({ method: "GET", url: base })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `${base}/complete`, payload: { messages: [{ role: "user", text: "x" }] } })).statusCode).toBe(403);
    expect(completeSimple).not.toHaveBeenCalled();
  });
});
