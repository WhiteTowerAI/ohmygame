// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { filterModels, groupModelsByProvider, ModelSelector, useAgentModels, useTextModels } from "../src/renderer/model-selector.js";
import type { AgentModel, AgentModelCatalog, AgentModelRef, AgentReasoningLevel } from "../src/shared/contracts.js";
import { MODELS_CHANGED_EVENT } from "../src/renderer/model-settings-events.js";
import { PROVIDER_ICONS } from "../src/renderer/provider-icons.js";
import { loadRecentModels, rememberModels } from "../src/renderer/model-recents.js";

const model: AgentModel = {
  provider: "openai",
  providerName: "OpenAI",
  id: "gpt-test",
  name: "GPT Test",
  reasoningLevels: ["off", "medium"],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("ModelSelector", () => {
  it("searches model names, IDs and provider metadata without changing their order", () => {
    const available = [model, { ...model, provider: "relay", providerName: "My Gateway", id: "vendor/fast", name: "Fast Model" }];
    expect(filterModels(available, "  GPT-TEST ")).toEqual([model]);
    expect(filterModels(available, "gateway")).toEqual([available[1]]);
    expect(filterModels(available, "fast model")).toEqual([available[1]]);
    expect(filterModels(available, "gateway fast")).toEqual([available[1]]);
    expect(filterModels(available, "missing")).toEqual([]);
    expect(filterModels(available, " ")).toEqual(available);
  });
  it("keeps recent models newest first, one entry each, and skips what it can't read", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
    expect(loadRecentModels(storage)).toEqual([]);
    rememberModels([{ provider: "a", id: "1", level: "high" }, { provider: "b", id: "2" }], storage);
    rememberModels([{ provider: "a", id: "1", level: "low" }], storage);
    expect(loadRecentModels(storage)).toEqual([{ provider: "a", id: "1", level: "low" }, { provider: "b", id: "2" }]);
    store.set("ohmygame:recent-models", JSON.stringify([{ provider: "a" }, "x", { provider: "c", id: "3", level: 1 }]));
    expect(loadRecentModels(storage)).toEqual([{ provider: "c", id: "3" }]);
    store.set("ohmygame:recent-models", "{");
    expect(loadRecentModels(storage)).toEqual([]);
  });

  it("allows recovery when models are available but none is selected", () => {
    const html = renderToStaticMarkup(
      <ModelSelector models={[model]} onChange={() => undefined} onReasoningChange={() => undefined} />,
    );

    expect(html).toContain("No model available");
    expect(html).not.toContain("disabled=\"\"");
  });

  it("offers to connect a model when none are available, and stays disabled while they load", () => {
    const none = renderToStaticMarkup(
      <ModelSelector models={[]} onChange={() => undefined} onReasoningChange={() => undefined} />,
    );
    expect(none).toContain("Connect a model");
    expect(none).not.toContain("disabled=\"\"");
    const loading = renderToStaticMarkup(
      <ModelSelector models={[]} status="loading" onChange={() => undefined} onReasoningChange={() => undefined} />,
    );
    expect(loading).toContain("disabled=\"\"");
  });

  it("keeps the current conversation model named when it is hidden from the menu", () => {
    const html = renderToStaticMarkup(
      <ModelSelector models={[]} value={model} onChange={() => undefined} onReasoningChange={() => undefined} />,
    );
    expect(html).toContain("GPT Test");
    expect(html).not.toContain("No model available");
  });

  it("groups models by provider while preserving provider and model order", () => {
    const groups = groupModelsByProvider([
      model,
      { ...model, provider: "anthropic", providerName: "Anthropic", id: "claude-test", name: "Claude Test" },
      { ...model, id: "gpt-test-mini", name: "GPT Test Mini" },
    ]);

    expect(groups.map((group) => ({
      provider: group.provider,
      providerName: group.providerName,
      models: group.models.map((item) => item.name),
    }))).toEqual([
      { provider: "openai", providerName: "OpenAI", models: ["GPT Test", "GPT Test Mini"] },
      { provider: "anthropic", providerName: "Anthropic", models: ["Claude Test"] },
    ]);
  });
});


describe("ModelSelector interaction", () => {
  let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
  const reasoningModel: AgentModel = { ...model, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] };
  const key = (target: Element, key: string) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  const type = (input: HTMLInputElement, text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const search = () => document.querySelector<HTMLInputElement>(".model-picker input")!;
  const browseAll = () => act(async () => document.querySelector<HTMLButtonElement>(".model-picker-more")!.click());
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    window.dispatchEvent(new Event(MODELS_CHANGED_EVENT));
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("shows model namespaces without changing titles, search, or selection IDs", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    const models: AgentModel[] = [
      { ...model, provider: "opencode-cli", providerName: "OpenCode", id: "github-copilot/gpt-5", name: "GPT 5" },
      { ...model, provider: "opencode-cli", providerName: "OpenCode", id: "openrouter/openai/gpt-5", name: "GPT 5" },
      { ...model, provider: "plugin.ohmygame.modelscope.modelscope", providerName: "ModelScope", id: "deepseek-ai/DeepSeek-V4-Pro", name: "deepseek-ai/DeepSeek-V4-Pro" },
      { ...model, provider: "plugin.ohmygame.siliconflow-cn.siliconflow-cn", providerName: "SiliconFlow CN", id: "MiniMaxAI/MiniMax-H3", name: "MiniMaxAI/MiniMax-H3" },
      { ...model, id: "org/custom", name: "Custom title" },
      { ...model, id: "projects/local/model", name: "projects/local/model" },
      { ...model, id: "plain-model", name: "plain-model" },
      { ...model, provider: "agent.example.plugin.cli", providerName: "Example", id: "models/gemini", name: "models/gemini" },
    ];
    const onChange = vi.fn();
    await act(async () => root.render(<ModelSelector models={models} onChange={onChange} onReasoningChange={() => {}} />));
    await act(async () => container.querySelector<HTMLButtonElement>(".model-selector-trigger")!.click());
    await browseAll();
    const rows = [...document.querySelectorAll<HTMLButtonElement>('.model-picker-list [role="option"]')];
    expect(rows.map((row) => [
      row.querySelector(".model-picker-item-name")?.textContent,
      row.querySelector(".model-picker-item-source")?.textContent,
    ])).toEqual([
      ["GPT 5", "github-copilot"],
      ["GPT 5", "openrouter"],
      ["DeepSeek-V4-Pro", "deepseek-ai"],
      ["MiniMax-H3", "MiniMaxAI"],
      ["Custom title", undefined],
      ["projects/local/model", undefined],
      ["plain-model", undefined],
      ["models/gemini", undefined],
    ]);
    expect(filterModels(models, "deepseek-ai")).toEqual([models[2]]);
    await act(async () => rows[2]!.click());
    expect(onChange.mock.calls[0]?.[0]).toBe(models[2]);
  });

  it("shows the saved model on a cold start while matching pickers share discovery", async () => {
    vi.useFakeTimers();
    const stored = { provider: "codex-cli", id: "saved-model" };
    const native = { ...stored, providerName: "Codex", name: "Saved Model", reasoningLevels: [] };
    const initial = deferred<AgentModelCatalog>();
    const fetchModels = vi.fn()
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValueOnce({ models: [model, native], defaultReasoningLevel: "medium" });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      const query = new URL(url, window.location.origin).searchParams;
      expect(query.get("background")).toBe("1");
      expect(JSON.parse(query.get("profiles")!)).toEqual({ "codex-cli": "work" });
      return Response.json(await fetchModels());
    });
    function Picker() {
      const catalog = useAgentModels({ agentRuntimes: true, accountProfiles: { "codex-cli": "work" } });
      return <ModelSelector models={catalog.models} status={catalog.status} value={stored} onChange={() => {}} onReasoningChange={() => {}} />;
    }
    await act(async () => root.render(<><Picker /><Picker /></>));
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".model-selector-trigger")];
    expect(buttons.map((button) => button.textContent)).toEqual(["saved-model", "saved-model"]);
    expect(fetchModels).toHaveBeenCalledOnce();

    await act(async () => initial.resolve({ models: [model], defaultReasoningLevel: "medium", loadingRuntimes: ["codex-cli"] }));
    await act(async () => buttons[0]!.click());
    expect(document.activeElement).toBe(search());
    await browseAll();
    expect(document.activeElement).toBe(search());
    expect(document.querySelector(".model-picker-list")?.textContent).toContain("GPT Test");
    await act(async () => vi.advanceTimersByTimeAsync(3_000));

    expect(buttons.map((button) => button.textContent)).toEqual(["Saved Model", "Saved Model"]);
    expect(document.activeElement).toBe(search());
    expect(document.querySelector(".model-picker-list")?.textContent).toContain("Saved Model");
    expect(fetchModels).toHaveBeenCalledTimes(2);
  });

  it("reuses catalogs across conversations and keeps a late response with its own account", async () => {
    const personal = deferred<AgentModelCatalog>();
    const workModel = { ...model, provider: "codex-cli", id: "work-model", name: "Work Model" };
    const personalModel = { ...model, provider: "codex-cli", id: "personal-model", name: "Personal Model" };
    const personalModelRef = { provider: personalModel.provider, id: personalModel.id };
    const read = vi.fn((id: string) => id === "personal" ? personal.promise : Promise.resolve({
      models: [workModel], defaultReasoningLevel: "medium",
    }));
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      const query = new URL(url, window.location.origin).searchParams;
      return Response.json(await read(JSON.parse(query.get("profiles")!)["codex-cli"]));
    });
    function Chat({ account, selected }: { account: string; selected: AgentModelRef }) {
      const catalog = useAgentModels({ agentRuntimes: true, accountProfiles: { "codex-cli": account } });
      return <ModelSelector models={catalog.models} status={catalog.status} value={selected} onChange={() => {}} onReasoningChange={() => {}} />;
    }
    await act(async () => root.render(<Chat key="first" account="personal" selected={personalModelRef} />));
    expect(container.querySelector(".model-selector-name")?.textContent).toBe("personal-model");
    await act(async () => root.render(<Chat key="second" account="work" selected={{ provider: workModel.provider, id: workModel.id }} />));
    expect(container.querySelector(".model-selector-name")?.textContent).toBe("Work Model");
    await act(async () => personal.resolve({ models: [personalModel], defaultReasoningLevel: "medium" }));
    expect(container.querySelector(".model-selector-name")?.textContent).toBe("Work Model");
    await act(async () => container.querySelector<HTMLButtonElement>(".model-selector-trigger")!.click());
    await browseAll();
    expect(document.querySelector(".model-picker-list")?.textContent).toContain("Work Model");
    expect(document.querySelector(".model-picker-list")?.textContent).not.toContain("Personal Model");

    await act(async () => root.render(<Chat key="third" account="personal" selected={personalModelRef} />));
    expect(container.querySelector(".model-selector-name")?.textContent).toBe("Personal Model");
    await act(async () => root.render(<Chat key="fourth" account="personal" selected={personalModelRef} />));
    expect(container.querySelector(".model-selector-name")?.textContent).toBe("Personal Model");
    expect(read.mock.calls).toEqual([["personal"], ["work"]]);
  });

  it("discards an in-flight catalog after settings change", async () => {
    const previous = deferred<AgentModelCatalog>();
    const replacement = { ...model, id: "new", name: "New default" };
    const read = vi.fn()
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce({ models: [replacement], defaultReasoningLevel: "medium" });
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/health") ? { status: "ok" } : await read()));
    function Catalog() {
      return <output>{useAgentModels().models.map((item) => item.name).join(", ")}</output>;
    }
    await act(async () => root.render(<Catalog />));
    await act(async () => { window.dispatchEvent(new Event(MODELS_CHANGED_EVENT)); });
    expect(container.textContent).toBe("New default");
    await act(async () => previous.resolve({ models: [model], defaultReasoningLevel: "medium" }));
    expect(container.textContent).toBe("New default");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("offers the canvas Pi's models and the coding agents' that run sealed, with the chat default among them", async () => {
    const sealed: AgentModel = { provider: "claude-code-cli", providerName: "Claude Code", id: "sonnet", name: "Sonnet", reasoningLevels: [], nativeReasoningLevels: ["low", "high"], standalone: true };
    const chatOnly: AgentModel = { provider: "agent.acme.gem.plain", providerName: "Gem", id: "fast", name: "Fast", reasoningLevels: [] };
    let catalog: AgentModelCatalog = { models: [model, sealed, chatOnly], defaultModel: { provider: sealed.provider, id: sealed.id }, defaultNativeReasoningLevel: "high", defaultReasoningLevel: "medium" };
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      expect(new URL(url, window.location.origin).searchParams.get("runtimes")).toBe("1");
      return Response.json(catalog);
    });
    function Catalog() {
      const text = useTextModels();
      return <output>{text.models.map((item) => item.name).join(", ")} | {text.defaultModel?.id} {text.defaultNativeReasoningLevel ?? "-"}</output>;
    }
    await act(async () => root.render(<Catalog />));
    expect(container.textContent).toBe("GPT Test, Sonnet | sonnet high");
    // A chat default that can't answer outside a conversation gives way to the first model.
    catalog = { ...catalog, defaultModel: { provider: chatOnly.provider, id: chatOnly.id } };
    await act(async () => { window.dispatchEvent(new Event(MODELS_CHANGED_EVENT)); });
    expect(container.textContent).toBe("GPT Test, Sonnet | gpt-test -");
    // The daemon's choice for answers outside a conversation wins, such as the app's Pi default.
    const other: AgentModel = { ...model, id: "gpt-other", name: "GPT Other" };
    catalog = { ...catalog, models: [model, other, sealed, chatOnly], textDefaultModel: { provider: other.provider, id: other.id } };
    await act(async () => { window.dispatchEvent(new Event(MODELS_CHANGED_EVENT)); });
    expect(container.textContent).toBe("GPT Test, GPT Other, Sonnet | gpt-other -");
  });

  it("quietly reloads a pending Pi catalog while keeping existing models available", async () => {
    vi.useFakeTimers();
    const next = { ...model, id: "new-model", name: "New model" };
    const fetchModels = vi.fn().mockResolvedValueOnce({ models: [model], defaultReasoningLevel: "medium", loadingProviders: ["openai"] })
      .mockResolvedValueOnce({ models: [model, next], defaultReasoningLevel: "medium" });
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/health") ? { status: "ok" } : await fetchModels()));
    function Catalog() {
      const catalog = useAgentModels();
      return <output>{catalog.status}: {catalog.models.map((item) => item.name).join(", ")}</output>;
    }
    await act(async () => root.render(<Catalog />));
    expect(container.textContent).toBe("ready: GPT Test");
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(container.textContent).toBe("ready: GPT Test, New model");
    expect(fetchModels).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(fetchModels).toHaveBeenCalledTimes(2);
  });

  it("shows each provider's logo in its heading, its tab and on the model button", async () => {
    const available: AgentModel[] = [
      model,
      { ...model, provider: "codex-cli", providerName: "Codex" },
      { ...model, provider: "claude-code-cli", providerName: "Claude Code" },
      { ...model, provider: "custom-1234", providerName: "My Gateway" },
    ];
    function Selector() {
      const [selected, setSelected] = useState(model);
      return <ModelSelector models={available} value={selected} onChange={setSelected} onReasoningChange={() => {}} />;
    }
    await act(async () => root.render(<Selector />));
    const trigger = container.querySelector<HTMLButtonElement>(".model-selector-trigger")!;
    expect(trigger.querySelector("img")?.getAttribute("src")).toBe(PROVIDER_ICONS.openai?.src);
    for (const selected of [...available.slice(1), model]) {
      await act(async () => trigger.click());
      await browseAll();
      const headings = [...document.querySelectorAll(".model-picker-heading")];
      expect(headings.map((heading) => heading.textContent)).toEqual(available.map((item) => item.provider.startsWith("custom") ? `M${item.providerName}` : item.providerName));
      expect(headings.slice(0, 3).map((heading) => heading.querySelector("img")?.getAttribute("src")))
        .toEqual(available.slice(0, 3).map((item) => PROVIDER_ICONS[item.provider]?.src));
      expect([...document.querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute("aria-label") ?? tab.textContent)).toEqual(["All", ...available.map((item) => item.providerName)]);
      await act(async () => document.querySelector<HTMLButtonElement>(`[title="${selected.provider}/${selected.id}"]`)!.click());
      const icon = trigger.querySelector("img");
      if (selected.provider.startsWith("custom")) {
        expect(icon).toBeNull();
        expect(trigger.querySelector(".provider-mark.is-initial")?.textContent).toBe("M");
      } else {
        expect(icon?.getAttribute("src")).toBe(PROVIDER_ICONS[selected.provider]?.src);
        expect(icon?.getAttribute("width")).toBe("14");
        expect(icon?.getAttribute("alt")).toBe("");
        expect(icon?.getAttribute("aria-hidden")).toBe("true");
      }
      expect(trigger.querySelector(".model-selector-name")?.textContent).toBe(selected.name);
    }
  });

  // The canvas offers coding agents' models too, with their own effort.
  it.each(["chat", "canvas"] as const)("selects an arbitrary native variant without changing Pi reasoning in the %s variant", async (variant) => {
    const native: AgentModel = { ...model, provider: "opencode-cli", reasoningLevels: [], nativeReasoningLevels: ["low", "balanced-custom"] };
    const onNativeReasoningChange = vi.fn(), onReasoningChange = vi.fn();
    await act(async () => root.render(<ModelSelector variant={variant} models={[native]} value={native} nativeReasoningLevel="low" onChange={() => {}} onReasoningChange={onReasoningChange} onNativeReasoningChange={onNativeReasoningChange} />));
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    const custom = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((option) => option.textContent === "balanced-custom")!;
    expect(custom).toBeDefined();
    await act(async () => custom.click());
    expect(onNativeReasoningChange).toHaveBeenCalledExactlyOnceWith("balanced-custom");
    expect(onReasoningChange).not.toHaveBeenCalled();
  });

  it.each(["chat", "canvas"] as const)("shows the model and reasoning in one button and sets thinking in one click in the %s variant", async (variant) => {
    const onChange = vi.fn(), onReasoningChange = vi.fn();
    function Selector() {
      const [level, setLevel] = useState<AgentReasoningLevel>("high");
      return <ModelSelector variant={variant} models={[reasoningModel]} value={reasoningModel} reasoningLevel={level} onChange={onChange} onReasoningChange={(next) => { onReasoningChange(next); setLevel(next); }} />;
    }
    await act(async () => root.render(<Selector />));
    expect(container.querySelectorAll("button")).toHaveLength(1);
    const button = container.querySelector<HTMLButtonElement>("button")!;
    expect(button.textContent).toContain(model.name);
    expect(button.querySelector(".model-selector-reasoning-value")?.textContent).toBe("High");
    await act(async () => button.click());
    expect(document.querySelector(".model-picker")?.id).toBe(button.getAttribute("aria-controls"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Search models");
    const thinking = document.querySelector('[role="radiogroup"]')!;
    expect(thinking.getAttribute("aria-label")).toBe("Thinking");
    const options = thinking.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    expect([...options].map((option) => option.textContent)).toEqual(["Low", "Medium", "High", "xHigh", "Max"]);
    expect(options[2]!.getAttribute("aria-checked")).toBe("true");
    await act(async () => options[3]!.click());
    expect(onReasoningChange).toHaveBeenCalledExactlyOnceWith("xhigh");
    expect(onChange).not.toHaveBeenCalled();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
    expect(button.querySelector(".model-selector-reasoning-value")?.textContent).toBe("xHigh");
    expect(button.getAttribute("aria-description")).toBe("Reasoning: xHigh");
  });

  it("brings a recent model back at the level it was last used at", async () => {
    const other: AgentModel = { ...reasoningModel, id: "other", name: "Other" };
    const agent: AgentModel = { ...model, provider: "codex-cli", providerName: "Codex", id: "agent", name: "Agent", reasoningLevels: [], nativeReasoningLevels: ["low", "high"] };
    const onChange = vi.fn();
    function Selector() {
      const [selected, setSelected] = useState<AgentModel>(reasoningModel);
      const [level, setLevel] = useState<AgentReasoningLevel>("max");
      const [native, setNative] = useState<string>();
      return <ModelSelector models={[reasoningModel, other, agent]} value={selected} reasoningLevel={level} nativeReasoningLevel={native}
        onReasoningChange={setLevel} onNativeReasoningChange={setNative} onChange={(next, reasoning, remembered) => {
          onChange(next.id, reasoning, remembered); setSelected(next); setLevel(reasoning); setNative(remembered);
        }} />;
    }
    await act(async () => root.render(<Selector />));
    const trigger = container.querySelector<HTMLButtonElement>(".model-selector-trigger")!;
    await act(async () => trigger.click());
    expect(document.querySelector(".model-picker-heading")).toBeNull();
    await browseAll();
    await act(async () => document.querySelector<HTMLButtonElement>('[title="openai/other"]')!.click());
    expect(onChange).toHaveBeenLastCalledWith("other", "max", undefined);
    await act(async () => trigger.click());
    await act(async () => document.querySelectorAll<HTMLButtonElement>('[role="radio"]')[0]!.click());
    await act(async () => trigger.click());
    await browseAll();
    await act(async () => document.querySelector<HTMLButtonElement>('[title="codex-cli/agent"]')!.click());
    await act(async () => trigger.click());
    await act(async () => document.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]!.click());

    // The card lists the others, newest first, each at its own level.
    await act(async () => trigger.click());
    const recent = [...document.querySelectorAll<HTMLButtonElement>('.model-picker-list [role="option"]')];
    expect(document.querySelector(".model-picker-heading")?.textContent).toBe("Recent");
    expect(recent.map((row) => row.textContent)).toEqual(["OtherLow", "GPT TestMax", "All models"]);
    await act(async () => recent[1]!.click());
    expect(onChange).toHaveBeenLastCalledWith("gpt-test", "max", "max");
    await act(async () => trigger.click());
    expect([...document.querySelectorAll('.model-picker-list [role="option"]')].map((row) => row.textContent)).toEqual(["AgentHigh", "OtherLow", "All models"]);
    // Enter picks the highlighted recent model.
    await key(search(), "ArrowDown");
    await key(search(), "Enter");
    expect(onChange).toHaveBeenLastCalledWith("agent", "off", "high");
    expect(loadRecentModels()[0]).toEqual({ provider: "codex-cli", id: "agent", level: "high" });
  });

  it("offers fast mode beside thinking for an agent model that has it, and brings it back with the model", async () => {
    const fastModel: AgentModel = { ...model, provider: "codex-cli", providerName: "Codex", id: "fast", name: "Fast", reasoningLevels: [], nativeReasoningLevels: ["low", "high"], fastMode: true };
    const plain: AgentModel = { ...fastModel, id: "plain", name: "Plain", fastMode: undefined };
    const onChange = vi.fn(), onFastModeChange = vi.fn();
    function Selector() {
      const [selected, setSelected] = useState<AgentModel>(fastModel);
      const [fast, setFast] = useState(false);
      return <ModelSelector models={[fastModel, plain]} value={selected} nativeReasoningLevel="low" fastMode={fast}
        onReasoningChange={() => {}} onNativeReasoningChange={() => {}}
        onFastModeChange={(enabled) => { onFastModeChange(enabled); setFast(enabled); }}
        onChange={(next, _level, rememberedLevel, rememberedFast) => { onChange(next.id, rememberedLevel, rememberedFast); setSelected(next); setFast(!!rememberedFast); }} />;
    }
    await act(async () => root.render(<Selector />));
    const trigger = container.querySelector<HTMLButtonElement>(".model-selector-trigger")!;
    await act(async () => trigger.click());
    const toggle = document.querySelector<HTMLButtonElement>(".model-picker-fast")!;
    expect(toggle.getAttribute("aria-label")).toBe("Fast: quicker replies, more usage");
    expect(toggle.getAttribute("aria-pressed")).toBeNull();
    await act(async () => toggle.click());
    expect(onFastModeChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(document.querySelector(".model-picker")).toBeNull();
    expect(trigger.querySelector(".model-selector-fast")).not.toBeNull();
    expect(trigger.getAttribute("aria-description")).toBe("Reasoning: Low, Fast");

    // A model without it shows no toggle; going back turns it on again.
    await act(async () => trigger.click());
    await browseAll();
    await act(async () => document.querySelector<HTMLButtonElement>('[title="codex-cli/plain"]')!.click());
    expect(onChange).toHaveBeenLastCalledWith("plain", undefined, undefined);
    expect(trigger.querySelector(".model-selector-fast")).toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector(".model-picker-fast")).toBeNull();
    const recent = document.querySelector<HTMLButtonElement>('.model-picker-list [role="option"]')!;
    expect(recent.querySelector(".model-selector-fast")?.getAttribute("aria-label")).toBe("Fast");
    await act(async () => recent.click());
    expect(onChange).toHaveBeenLastCalledWith("fast", "low", true);
    expect(trigger.querySelector(".model-selector-fast")).not.toBeNull();

    // Remembered off, it comes back off.
    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".model-picker-fast")!.click());
    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[title="codex-cli/plain"]')!.click());
    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[title="codex-cli/fast"]')!.click());
    expect(onChange).toHaveBeenLastCalledWith("fast", "low", false);
  });

  it("leaves fast mode out where the picker isn't given a way to change it", async () => {
    const fastModel: AgentModel = { ...model, provider: "codex-cli", providerName: "Codex", reasoningLevels: [], nativeReasoningLevels: ["low", "high"], fastMode: true };
    await act(async () => root.render(<ModelSelector models={[fastModel]} value={fastModel} fastMode onChange={() => {}} onReasoningChange={() => {}} />));
    expect(container.querySelector(".model-selector-fast")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(document.querySelector(".model-picker-fast")).toBeNull();
  });

  it("searches from the card in the same box, filters by provider, and steps back", async () => {
    const other: AgentModel = { ...model, provider: "anthropic", providerName: "Anthropic", id: "claude-test", name: "Claude Test" };
    const onChange = vi.fn();
    await act(async () => root.render(<ModelSelector models={[reasoningModel, other]} value={reasoningModel} onChange={onChange} onReasoningChange={() => {}} />));
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    const input = search();
    await type(input, "claude");
    expect(search()).toBe(input);
    expect(document.querySelector(".model-picker")?.classList.contains("is-listing")).toBe(true);
    expect(input.getAttribute("aria-activedescendant")).toBe(document.querySelector('.model-picker-list [role="option"]')?.id);
    await type(input, "");
    expect(document.querySelector(".model-picker-more")).not.toBeNull();
    await browseAll();
    await act(async () => document.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Anthropic"]')!.click());
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Anthropic");
    expect([...document.querySelectorAll('.model-picker-list [role="option"]')].map((row) => row.textContent)).toEqual(["Claude Test"]);
    expect(document.activeElement).toBe(input);
    await key(input, "Backspace");
    expect(document.querySelector(".model-picker-more")).not.toBeNull();
    await type(input, "claude");
    await key(input, "Enter");
    expect(onChange).toHaveBeenCalledExactlyOnceWith(other, "medium", undefined, undefined);
  });

  it("says where a model comes from on the canvas when there is none", async () => {
    await act(async () => root.render(<ModelSelector variant="canvas" models={[]} onChange={() => {}} onReasoningChange={() => {}} />));
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    const setup = document.querySelector(".model-picker-setup")!;
    expect(setup.textContent).toBe("Connect a provider, or turn on an agent.ProvidersAgents");
    await act(async () => [...setup.querySelectorAll("button")].at(-1)!.click());
    expect(window.location.hash).toBe("#/settings/agents");
    expect(document.querySelector(".model-picker")).toBeNull();
  });

  it("anchors the card and the list beside the button at their own heights", async () => {
    // The list 400px tall and the card 200px, opened from a button at y=700.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("model-picker")) return { width: 320, height: this.classList.contains("is-listing") ? 400 : 200 } as DOMRect;
      return { top: 700, bottom: 726, left: 300, right: 500 } as DOMRect;
    });
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("innerWidth", 1000);
    await act(async () => root.render(<ModelSelector models={[reasoningModel]} value={reasoningModel} onChange={() => {}} onReasoningChange={() => {}} />));
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    const picker = document.querySelector<HTMLElement>(".model-picker")!;
    expect(picker.style.top).toBe("496px");
    await browseAll();
    expect(picker.style.top).toBe("296px");
    await act(async () => document.querySelector<HTMLButtonElement>(".model-picker-back")!.click());
    expect(picker.style.top).toBe("496px");
  });

  it("steps back from the list with Escape, closes from the card, and restores focus", async () => {
    await act(async () => root.render(<ModelSelector models={[reasoningModel]} value={reasoningModel} onChange={() => {}} onReasoningChange={() => {}} />));
    const button = container.querySelector<HTMLButtonElement>("button")!;
    await act(async () => button.click());
    await key(search(), "ArrowDown");
    expect(search().getAttribute("aria-activedescendant")).toBe(document.querySelector(".model-picker-more")?.id);
    await key(search(), "Enter");
    expect(document.querySelector(".model-picker")?.classList.contains("is-listing")).toBe(true);
    await key(search(), "Escape");
    expect(document.querySelector(".model-picker-more")).not.toBeNull();
    await key(search(), "Escape");
    expect(document.querySelector(".model-picker")).toBeNull();
    expect(document.activeElement).toBe(button);
    await act(async () => button.click());
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("clamps the level when switching models and hides reasoning for a single supported level", async () => {
    const limited: AgentModel = { ...model, id: "limited", name: "Limited", reasoningLevels: ["off", "low", "high"] };
    const fixed: AgentModel = { ...model, id: "fixed", name: "Fixed", reasoningLevels: ["off"] };
    const onChange = vi.fn();
    function Selector() {
      const [selected, setSelected] = useState(reasoningModel);
      const [level, setLevel] = useState<AgentReasoningLevel>("xhigh");
      return <ModelSelector models={[reasoningModel, limited, fixed]} value={selected} reasoningLevel={level} onReasoningChange={() => {}} onChange={(next, reasoning) => {
        onChange(next, reasoning); setSelected(next); setLevel(reasoning);
      }} />;
    }
    await act(async () => root.render(<Selector />));
    const modelButton = container.querySelector<HTMLButtonElement>('[aria-label="Model"]')!;
    await act(async () => modelButton.click());
    await browseAll();
    await act(async () => document.querySelector<HTMLButtonElement>('[title="openai/limited"]')!.click());
    expect(onChange).toHaveBeenLastCalledWith(limited, "high");
    expect(modelButton.querySelector(".model-selector-reasoning-value")?.textContent).toBe("High");
    expect(document.activeElement).toBe(modelButton);
    await act(async () => modelButton.click());
    await browseAll();
    await act(async () => document.querySelector<HTMLButtonElement>('[title="openai/fixed"]')!.click());
    expect(onChange).toHaveBeenLastCalledWith(fixed, "off");
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(modelButton.querySelector(".model-selector-reasoning-value")).toBeNull();
    await act(async () => modelButton.click());
    expect(document.querySelector(".model-picker-thinking")).toBeNull();
  });

  it("disables the button and closes an open picker while the composer is busy", async () => {
    const props = { models: [reasoningModel], value: reasoningModel, onChange: () => {}, onReasoningChange: () => {} };
    await act(async () => root.render(<ModelSelector {...props} />));
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => root.render(<ModelSelector {...props} disabled />));
    expect(document.querySelector(".model-picker")).toBeNull();
    expect([...container.querySelectorAll<HTMLButtonElement>("button")].every((button) => button.disabled)).toBe(true);
  });
});
