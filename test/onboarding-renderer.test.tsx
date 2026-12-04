// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentModelCatalog,
  CustomProviderDetails,
  ModelAuthEvent,
  ProviderSummary,
} from "../src/shared/contracts.js";
import {
  INITIAL_ONBOARDING_STATE,
  type OnboardingState,
  type OnboardingStep,
} from "../src/shared/onboarding.js";

const api = vi.hoisted(() => ({
  startModelProviderLogin: vi.fn(),
  cancelModelAuth: vi.fn(),
  respondToModelAuth: vi.fn(),
  subscribeToModelAuth: vi.fn(),
  notifyAgentModelsChanged: vi.fn(),
  getOnboardingState: vi.fn(),
  updateOnboardingState: vi.fn(),
  waitForRuntime: vi.fn(),
  listProviders: vi.fn(),
  listAgentRuntimes: vi.fn(),
  readPluginAgentIcon: vi.fn(),
  updateAgentRuntime: vi.fn(),
  loginAgentRuntime: vi.fn(),
  recheckAgentRuntime: vi.fn(),
  listModels: vi.fn(),
  listImageModelCatalog: vi.fn(),
  listVideoModelCatalog: vi.fn(),
  listModel3DCatalog: vi.fn(),
  setDefaultMediaModel: vi.fn(),
  getCustomProvider: vi.fn(),
  discoverCustomProviderModels: vi.fn(),
  saveCustomProvider: vi.fn(),
  setProviderEnabled: vi.fn(),
  updateAgentDefaults: vi.fn(),
}));
vi.doMock(path.resolve("src/renderer/api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/api.js")>()),
  ...api,
}));
const { applyLanguagePreference } = await import("../src/renderer/i18n.js");
const { Onboarding } = await import("../src/renderer/onboarding.js");
const { useModelProviderAuth } =
  await import("../src/renderer/use-model-provider-auth.js");
const { useOnboarding } = await import("../src/renderer/use-onboarding.js");
const { CustomProviderDialog } =
  await import("../src/renderer/custom-provider-dialog.js");

type Stream = { onEvent: (event: ModelAuthEvent) => void; onError: () => void };
const streams: Stream[] = [];
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const provider: ProviderSummary = {
  id: "openrouter",
  name: "OpenRouter",
  configured: false,
  capabilities: ["language"],
  status: "not_configured",
  methods: [{ type: "api_key", label: "API key" }],
};
const catalog: AgentModelCatalog = {
  models: [],
  defaultReasoningLevel: "medium",
};
const customProvider: CustomProviderDetails = {
  id: "custom:test",
  name: "Test provider",
  baseUrl: "http://localhost:11434/v1",
  api: "openai-completions",
  authentication: "none",
  models: [
    {
      id: "test-model",
      name: "Test model",
      api: "openai-completions",
      contextWindow: 32000,
      maxTokens: 4096,
      reasoning: false,
      supportsImages: false,
      usages: { language: true },
    },
  ],
  hiddenModelIds: [],
};
beforeEach(() => {
  Object.values(api).forEach((mock) => mock.mockReset());
  streams.length = 0;
  localStorage.clear();
  applyLanguagePreference("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "ohMyGameDesktop", {
    configurable: true,
    value: undefined,
  });
  api.startModelProviderLogin.mockResolvedValue("operation");
  api.cancelModelAuth.mockResolvedValue(undefined);
  api.respondToModelAuth.mockResolvedValue(undefined);
  api.notifyAgentModelsChanged.mockImplementation(() => {
    window.dispatchEvent(new Event("ohmygame-models-changed"));
  });
  api.subscribeToModelAuth.mockImplementation((_id, stream) => {
    streams.push(stream);
    return vi.fn();
  });
  api.waitForRuntime.mockResolvedValue(undefined);
  api.getOnboardingState.mockResolvedValue(INITIAL_ONBOARDING_STATE);
  api.updateOnboardingState.mockImplementation(async (state) => ({
    version: 1,
    ...state,
  }));
  api.listProviders.mockResolvedValue([provider]);
  api.listAgentRuntimes.mockResolvedValue([]);
  api.listModels.mockResolvedValue(catalog);
  api.listImageModelCatalog.mockResolvedValue({ models: [] });
  api.listVideoModelCatalog.mockResolvedValue({ models: [] });
  api.listModel3DCatalog.mockResolvedValue({ models: [] });
  api.getCustomProvider.mockResolvedValue(customProvider);
  api.discoverCustomProviderModels.mockResolvedValue({
    models: customProvider.models,
  });
  api.saveCustomProvider.mockImplementation(async () => {
    api.notifyAgentModelsChanged();
    return customProvider;
  });
  api.setProviderEnabled.mockImplementation(async (id, enabled) => {
    api.notifyAgentModelsChanged();
    return { ...provider, id, configured: true, enabled };
  });
  api.updateAgentDefaults.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  applyLanguagePreference("en");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function button(label: string) {
  const result = [...container.querySelectorAll("button")].find(
    (item) =>
      (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
  );
  if (!result) throw new Error(`Missing button: ${label}`);
  return result;
}
function stepButton(step: OnboardingStep) {
  return container.querySelector<HTMLButtonElement>(
    `.onboarding-progress > button:nth-child(${step === "welcome" ? 1 : 2})`,
  )!;
}
function providerButton(name: string, label: string) {
  const row = [...container.querySelectorAll('[role="group"]')].find(
    (item) => item.getAttribute("aria-label") === name,
  );
  const result = [...(row?.querySelectorAll("button") ?? [])].find(
    (item) =>
      (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
  );
  if (!result) throw new Error(`Missing ${name} button: ${label}`);
  return result;
}
function rowMainButton(name: string) {
  const result = container.querySelector<HTMLButtonElement>(
    `.onboarding-row-main[aria-label="${name}"]`,
  );
  if (!result) throw new Error(`Missing selectable row: ${name}`);
  return result;
}
async function chooseInstalledAgent(name: string) {
  await act(async () => rowMainButton(name).click());
}
async function showConnection(element: ReactNode, installedAgent?: string) {
  await act(async () => root.render(element));
  if (installedAgent) await chooseInstalledAgent(installedAgent);
}
async function openUninstalledDisclosure() {
  const disclosure = container.querySelector<HTMLButtonElement>(
    ".onboarding-disclosure",
  );
  if (!disclosure) throw new Error("Missing uninstalled agents disclosure");
  if (disclosure.getAttribute("aria-expanded") !== "true") {
    await act(async () => disclosure.click());
  }
}
async function openCustomProvider() {
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Add custom provider"]')!
      .click(),
  );
}
async function fillInput(placeholder: string, value: string) {
  const input = [...container.querySelectorAll("input")].find(
    (item) => item.placeholder === placeholder,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function fillCustomProvider() {
  await fillInput("My provider", "Test provider");
  await fillInput("https://api.example.com/v1", customProvider.baseUrl);
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Authentication"]')!
      .click(),
  );
  // The kit select lists its options in a popover on the document body.
  await act(async () =>
    [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent === "No API key")!
      .click(),
  );
}
async function event(value: Omit<ModelAuthEvent, "id" | "operationId">) {
  await act(async () =>
    streams
      .at(-1)!
      .onEvent({ id: 1, operationId: "operation", ...value } as ModelAuthEvent),
  );
}
const secretPrompt = (id: string): ModelAuthEvent => ({
  id: 1,
  operationId: "operation",
  type: "prompt",
  promptId: id,
  prompt: { type: "secret", message: "API key" },
});

describe("shared model authorization lifecycle", () => {
  let auth: ReturnType<typeof useModelProviderAuth>;
  const completed = vi.fn(),
    cancelled = vi.fn(),
    failed = vi.fn();
  function Harness({ method = "api_key" }: { method?: "api_key" | "oauth" }) {
    auth = useModelProviderAuth({
      providerId: "openrouter",
      method,
      onCompleted: completed,
      onCancelled: cancelled,
      onFailed: failed,
    });
    return null;
  }
  beforeEach(() => {
    completed.mockClear();
    cancelled.mockClear();
    failed.mockClear();
  });

  it("cancels a start that resolves after its screen has closed", async () => {
    const start = deferred<string>();
    api.startModelProviderLogin.mockReturnValue(start.promise);
    await act(async () => root.render(<Harness />));
    await act(async () => root.render(null));
    await act(async () => start.resolve("late-operation"));
    expect(api.cancelModelAuth).toHaveBeenCalledWith("late-operation");
    expect(api.subscribeToModelAuth).not.toHaveBeenCalled();
  });

  it("retains the next prompt when it arrives before the response request resolves", async () => {
    const response = deferred<void>();
    api.respondToModelAuth.mockReturnValue(response.promise);
    await act(async () => root.render(<Harness />));
    await act(async () => streams[0]!.onEvent(secretPrompt("first")));
    let pending!: Promise<void>;
    await act(async () => {
      pending = auth.respond("test-key");
    });
    expect(auth.responding).toBe(true);
    await act(async () => streams[0]!.onEvent(secretPrompt("second")));
    await act(async () => {
      response.resolve();
      await pending;
    });
    expect(auth.prompt?.id).toBe("second");
    expect(auth.responding).toBe(false);
  });

  it("opens an OAuth URL once and does not cancel a completed flow", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await act(async () => root.render(<Harness method="oauth" />));
    const notification = {
      type: "notification" as const,
      notification: {
        type: "auth_url" as const,
        url: "https://auth.example.test/login",
      },
    };
    await event(notification);
    await event(notification);
    expect(open).toHaveBeenCalledOnce();
    await event({ type: "completed" });
    expect(completed).toHaveBeenCalledOnce();
    expect(api.notifyAgentModelsChanged).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    expect(api.cancelModelAuth).not.toHaveBeenCalled();
  });

  it("ignores stale authorization events after cancellation", async () => {
    await act(async () => root.render(<Harness />));
    const stream = streams[0]!;
    await act(async () => auth.cancel());
    await act(async () => {
      stream.onEvent({ id: 1, operationId: "operation", type: "cancelled" });
      stream.onEvent({ id: 2, operationId: "operation", type: "completed" });
      stream.onError();
    });
    expect(cancelled).toHaveBeenCalledOnce();
    expect(completed).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });
});

describe("first-run screens", () => {
  it("keeps saved built-in and custom providers connected without reopening their credentials", async () => {
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
      {
        ...provider,
        id: customProvider.id,
        name: "Local server",
        custom: true,
        configured: true,
        status: "connected",
      },
    ]);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    for (const name of ["OpenRouter", "Local server"]) {
      expect(providerButton(name, "Connected").disabled).toBe(true);
    }
    expect(api.startModelProviderLogin).not.toHaveBeenCalled();
    expect(api.getCustomProvider).not.toHaveBeenCalled();
    expect(api.saveCustomProvider).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Enter studio");
  });

  it("refreshes a stale provider before starting authorization and preserves its saved connection", async () => {
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
    ]);
    await act(async () => providerButton("OpenRouter", "API key").click());
    expect(providerButton("OpenRouter", "Connected").disabled).toBe(true);
    expect(api.startModelProviderLogin).not.toHaveBeenCalled();
  });

  it("enables a saved custom provider without reopening or replacing its credential", async () => {
    api.listProviders.mockResolvedValue([
      {
        ...provider,
        id: customProvider.id,
        name: "Local server",
        custom: true,
        configured: true,
        status: "connected",
        enabled: false,
      },
    ]);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await act(async () => providerButton("Local server", "Enable").click());
    expect(api.setProviderEnabled).toHaveBeenCalledWith(
      customProvider.id,
      true,
    );
    expect(api.startModelProviderLogin).not.toHaveBeenCalled();
    expect(api.getCustomProvider).not.toHaveBeenCalled();
    expect(api.saveCustomProvider).not.toHaveBeenCalled();
  });

  it("preserves a provider configured elsewhere before retrying failed authorization", async () => {
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await act(async () => providerButton("OpenRouter", "API key").click());
    await event({ type: "error", error: "Sign-in failed" } as Omit<
      ModelAuthEvent,
      "id" | "operationId"
    >);
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
    ]);
    await act(async () => button("Retry").click());
    expect(providerButton("OpenRouter", "Connected").disabled).toBe(true);
    expect(api.startModelProviderLogin).toHaveBeenCalledOnce();
    expect(api.respondToModelAuth).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Sign-in failed");
  });

  it("switches steps using the bottom navigation and cancels authorization when leaving", async () => {
    const change = vi.fn().mockResolvedValue(undefined);
    function Harness() {
      const [step, setStep] = useState<OnboardingStep>("welcome");
      return (
        <Onboarding
          step={step}
          onStepChange={async (next) => {
            await change(next);
            setStep(next);
          }}
          onFinish={vi.fn()}
        />
      );
    }
    await act(async () => root.render(<Harness />));
    expect(
      container.querySelectorAll(".onboarding-progress > button"),
    ).toHaveLength(2);
    expect(stepButton("welcome").getAttribute("aria-current")).toBe("step");
    expect(container.querySelector("h1")?.textContent).toBe(
      "Welcome to OhMyGame",
    );
    await act(async () => stepButton("connect").click());
    expect(change).toHaveBeenLastCalledWith("connect");
    expect(container.querySelector("h1")?.textContent).toBe("Connect AI");
    await act(async () => providerButton("OpenRouter", "API key").click());
    await act(async () => stepButton("welcome").click());
    expect(change).toHaveBeenLastCalledWith("welcome");
    expect(container.querySelector("h1")?.textContent).toBe(
      "Welcome to OhMyGame",
    );
    expect(api.cancelModelAuth).toHaveBeenCalledWith("operation");
    await act(async () => stepButton("connect").click());
    expect(container.querySelector("h1")?.textContent).toBe("Connect AI");
    expect(stepButton("connect").getAttribute("aria-current")).toBe("step");
    expect(stepButton("welcome").hasAttribute("aria-current")).toBe(false);
  });

  it("applies language, theme, and palette live on the welcome screen and pets the pixel pup", async () => {
    await act(async () =>
      root.render(
        <Onboarding step="welcome" onStepChange={vi.fn()} onFinish={vi.fn()} />,
      ),
    );
    expect(
      container.querySelector(".onboarding-brand .brand-logo"),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[role="radiogroup"][aria-label="Interface language"]',
      ),
    ).not.toBeNull();
    const themeGroup = container.querySelector(
      '[role="radiogroup"][aria-label="Theme"]',
    )!;
    const darkRadio = [
      ...themeGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((item) => item.textContent === "Dark")!;
    await act(async () => darkRadio.click());
    expect(darkRadio.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.dataset.appearance).toBe("dark");

    const paletteGroup = container.querySelector(
      '[role="radiogroup"][aria-label="Palette"]',
    )!;
    const warmRadio = [
      ...paletteGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((item) => item.textContent === "Warm")!;
    await act(async () => warmRadio.click());
    expect(warmRadio.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.dataset.palette).toBe("warm");

    await act(async () => button("Pet pixel pup").click());
    expect(container.querySelector(".onboarding-pup-bubble")?.textContent).toBe(
      "Woof!",
    );

    const langGroup = container.querySelector(
      '[role="radiogroup"][aria-label="Interface language"]',
    )!;
    const zhButton = [
      ...langGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((item) => item.textContent === "简体中文")!;
    await act(async () => zhButton.click());
    expect(container.querySelector("h1")?.textContent).toBe(
      "欢迎使用 OhMyGame",
    );
    expect(button("继续").disabled).toBe(false);
  });

  it("dismisses a replayed onboarding session when Close is clicked without overwriting saved state", async () => {
    const close = vi.fn();
    const finish = vi.fn();
    await act(async () =>
      root.render(
        <Onboarding
          step="welcome"
          replaying
          onClose={close}
          onStepChange={vi.fn()}
          onFinish={finish}
        />,
      ),
    );
    await act(async () => button("Close").click());
    expect(close).toHaveBeenCalledOnce();
    expect(finish).not.toHaveBeenCalled();
  });

  it("hides the legacy Codex entry and starts the chosen provider's authorization", async () => {
    api.listProviders.mockResolvedValue(
      ["openai-codex", "openai"].map((id) => ({
        ...provider,
        id,
        name: id,
        methods: [{ type: "oauth", label: "Sign in" }],
      })),
    );
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    expect(container.querySelector("h1")?.textContent).toBe("Connect AI");
    expect(providerButton("openai", "Sign in")).toBeDefined();
    expect(container.querySelector('[aria-label="openai-codex"]')).toBeNull();
    expect(container.textContent).not.toContain("More providers");
    await act(async () => providerButton("openai", "Sign in").click());
    expect(api.startModelProviderLogin).toHaveBeenCalledWith("openai", "oauth");
  });

  it("offers chat sign-in when OpenAI only has an image connection", async () => {
    const openai: ProviderSummary = {
      ...provider,
      id: "openai",
      name: "OpenAI",
      configured: true,
      languageConfigured: false,
      imageConfigured: true,
      status: "connected",
      methods: [{ type: "oauth", label: "Sign in" }],
    };
    api.listProviders.mockResolvedValue([openai]);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    expect(container.textContent).not.toContain("Connected");
    await act(async () => providerButton("OpenAI", "Sign in").click());
    expect(api.startModelProviderLogin).toHaveBeenCalledWith("openai", "oauth");
  });

  it("lets a failed step save be retried", async () => {
    const step = vi
      .fn()
      .mockRejectedValueOnce(new Error("Could not save setup"))
      .mockResolvedValue(undefined);
    const finish = vi.fn().mockResolvedValue(undefined);
    await act(async () =>
      root.render(
        <Onboarding step="welcome" onStepChange={step} onFinish={finish} />,
      ),
    );
    expect(container.textContent).not.toContain("Skip for now");
    await act(async () => button("Continue").click());
    expect(container.textContent).toContain("Could not save setup");
    await act(async () => button("Retry").click());
    expect(step).toHaveBeenCalledTimes(2);
    expect(step).toHaveBeenLastCalledWith("connect");
    expect(finish).not.toHaveBeenCalled();
  });

  it("skips connecting a model to enter the studio directly and retries a failed skip save", async () => {
    const save = deferred<void>();
    const change = vi.fn();
    const finish = vi
      .fn()
      .mockReturnValueOnce(save.promise)
      .mockResolvedValue(undefined);
    await showConnection(
      <Onboarding step="connect" onStepChange={change} onFinish={finish} />,
    );
    // With no model yet there is no way in to press, only skipping.
    expect(container.textContent).not.toContain("Enter studio");
    expect(finish).not.toHaveBeenCalled();
    await act(async () => button("Skip for now").click());
    expect(finish).toHaveBeenCalledWith("skipped");
    expect(change).not.toHaveBeenCalled();
    expect(button("Skip for now").disabled).toBe(true);
    expect(container.textContent).not.toContain("Enter studio");
    expect(stepButton("welcome").disabled).toBe(true);
    expect(stepButton("connect").disabled).toBe(true);
    await act(async () => save.reject(new Error("Could not save setup")));
    expect(container.textContent).toContain("Could not save setup");
    expect(button("Skip for now").disabled).toBe(false);
    expect(container.textContent).not.toContain("Enter studio");
    await act(async () => button("Retry").click());
    expect(finish).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenLastCalledWith("skipped");
    expect(container.textContent).not.toContain("Could not save setup");
  });

  it("records completion after connecting a provider with a visible language model", async () => {
    const finish = vi.fn().mockResolvedValue(undefined);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
    );
    expect(container.textContent).not.toContain("Enter studio");
    await act(async () => providerButton("OpenRouter", "API key").click());
    expect(container.textContent).not.toContain("Enter studio");
    expect(api.startModelProviderLogin).toHaveBeenCalledWith(
      "openrouter",
      "api_key",
    );
    await act(async () => streams[0]!.onEvent(secretPrompt("key")));
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    const readyModel = {
      provider: "openrouter",
      id: "test",
      name: "Test model",
      reasoningLevels: ["off"] as const,
    };
    api.listModels.mockResolvedValue({
      ...catalog,
      models: [readyModel],
    });
    api.listProviders.mockResolvedValue([{ ...provider, configured: true }]);
    await event({ type: "completed" });
    expect(container.querySelector('[aria-label="Default model"]')).toBeNull();
    expect(container.querySelector(".onboarding-ready")?.textContent).toContain(
      "Test model",
    );
    expect(button("Enter studio").disabled).toBe(false);
    expect(finish).not.toHaveBeenCalled();
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledWith({
      model: readyModel,
      reasoningLevel: "off",
    });
    expect(finish).toHaveBeenCalledWith("completed");
  });

  it("makes the provider connected during setup supply its recommended default model", async () => {
    const anthropic: ProviderSummary = {
      ...provider,
      id: "anthropic",
      name: "Anthropic",
    };
    const models: AgentModelCatalog["models"] = [
      {
        provider: "openai",
        id: "gpt-5.5",
        name: "GPT-5.5",
        providerName: "OpenAI",
        reasoningLevels: ["low", "medium"],
      },
      {
        provider: "anthropic",
        id: "claude-3-haiku",
        name: "Claude 3 Haiku",
        providerName: "Anthropic",
        reasoningLevels: ["off"],
      },
      {
        provider: "anthropic",
        id: "claude-opus-4-8",
        name: "Claude Opus 4.8",
        providerName: "Anthropic",
        reasoningLevels: ["off", "high"],
      },
    ];
    let defaultModel = { provider: "openai", id: "gpt-5.5" };
    api.listProviders.mockResolvedValue([anthropic]);
    const finish = vi.fn().mockResolvedValue(undefined);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
    );
    await act(async () => providerButton("Anthropic", "API key").click());
    api.listProviders.mockResolvedValue([
      { ...anthropic, configured: true, status: "connected" },
    ]);
    api.listModels.mockImplementation(async () => ({
      ...catalog,
      models,
      defaultModel,
    }));
    api.updateAgentDefaults.mockImplementation(async ({ model }) => {
      defaultModel = { provider: model.provider, id: model.id };
    });
    await event({ type: "completed" });
    expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledWith({
      model: models[2],
      reasoningLevel: "high",
    });
    expect(finish).toHaveBeenCalledWith("completed");
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    const ready = container.querySelector(".onboarding-ready")!;
    expect(
      ready
        .querySelector('button[aria-haspopup="listbox"]')
        ?.getAttribute("aria-label"),
    ).toBe("Default model: Claude Opus 4.8");
    expect(container.textContent).not.toContain("Skip for now");
  });

  it("keeps setup busy while saving the connected provider's default across catalog refreshes", async () => {
    const save = deferred<void>();
    const finish = vi.fn().mockResolvedValue(undefined);
    const models: AgentModelCatalog["models"] = [
      {
        provider: provider.id,
        providerName: provider.name,
        id: "test-model",
        name: "Test model",
        reasoningLevels: ["medium"],
      },
    ];
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
    );
    await act(async () => providerButton(provider.name, "API key").click());
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
    ]);
    api.listModels.mockResolvedValue({ ...catalog, models });
    api.updateAgentDefaults.mockReturnValue(save.promise);

    await event({ type: "completed" });
    expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledOnce();
    expect(button("Enter studio").disabled).toBe(true);
    expect(stepButton("welcome").disabled).toBe(true);
    await act(async () => button("Enter studio").click());
    expect(finish).not.toHaveBeenCalled();

    await act(async () => save.resolve());
    expect(finish).toHaveBeenCalledWith("completed");
    expect(button("Enter studio").disabled).toBe(false);
  });

  it("retries saving the connected provider's default without repeating authorization", async () => {
    const models: AgentModelCatalog["models"] = [
      {
        provider: provider.id,
        providerName: provider.name,
        id: "test-model",
        name: "Test model",
        reasoningLevels: ["medium"],
      },
    ];
    const finish = vi.fn().mockResolvedValue(undefined);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
    );
    await act(async () => providerButton(provider.name, "API key").click());
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
    ]);
    api.listModels.mockResolvedValue({ ...catalog, models });
    api.updateAgentDefaults.mockRejectedValueOnce(
      new Error("Saving default failed"),
    );

    await event({ type: "completed" });
    await act(async () => button("Enter studio").click());
    expect(container.textContent).toContain("Saving default failed");
    await act(async () => button("Retry").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledTimes(2);
    expect(api.startModelProviderLogin).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith("completed");
    expect(container.textContent).not.toContain("Saving default failed");
  });

  it("retries selecting a re-enabled provider's default after the enable has already succeeded", async () => {
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, enabled: false },
    ]);
    api.listModels.mockResolvedValue({
      ...catalog,
      models: [
        {
          provider: provider.id,
          providerName: provider.name,
          id: "test-model",
          name: "Test model",
          reasoningLevels: ["medium"],
        },
      ],
    });
    api.setProviderEnabled.mockImplementation(async () => {
      api.listProviders.mockResolvedValue([
        { ...provider, configured: true, enabled: true },
      ]);
      api.notifyAgentModelsChanged();
      return { ...provider, configured: true, enabled: true };
    });
    api.updateAgentDefaults.mockRejectedValueOnce(
      new Error("Saving default failed"),
    );
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );

    await act(async () => providerButton(provider.name, "Enable").click());
    await act(async () => button("Enter studio").click());
    expect(container.textContent).toContain("Saving default failed");
    await act(async () => button("Retry").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledTimes(2);
    expect(api.setProviderEnabled).toHaveBeenCalledOnce();
  });

  it("finishes saving a custom provider's default after the provider form has stopped saving", async () => {
    const saveDefault = deferred<void>();
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await openCustomProvider();
    await fillCustomProvider();
    api.listModels.mockResolvedValue({
      ...catalog,
      models: [
        {
          provider: customProvider.id,
          providerName: customProvider.name,
          id: "test-model",
          name: "Test model",
          reasoningLevels: ["off"],
        },
      ],
    });
    api.updateAgentDefaults.mockReturnValue(saveDefault.promise);

    await act(async () => button("Connect").click());
    await act(async () => button("Add provider").click());
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(api.saveCustomProvider).toHaveBeenCalledOnce();
    expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledOnce();
    expect(button("Enter studio").disabled).toBe(true);
    expect(stepButton("welcome").disabled).toBe(true);

    await act(async () => saveDefault.resolve());
    expect(button("Enter studio").disabled).toBe(false);
  });

  it("pre-fills the inline custom provider form when configuring a local preset", async () => {
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await act(async () => providerButton("Ollama", "Configure").click());
    expect(container.querySelector("h1")?.textContent).toBe("Ollama");
    expect(
      container.querySelector<HTMLInputElement>(
        'input[placeholder="My provider"]',
      )?.value,
    ).toBe("Ollama");
    expect(
      container.querySelector<HTMLInputElement>(
        'input[placeholder="https://api.example.com/v1"]',
      )?.value,
    ).toBe("http://localhost:11434/v1");
  });

  it("changes the default model from the ready line", async () => {
    const models: AgentModelCatalog["models"] = [
      {
        provider: "openrouter",
        id: "first",
        name: "First",
        providerName: "OpenRouter",
        reasoningLevels: ["medium"],
      },
      {
        provider: "openrouter",
        id: "second",
        name: "Second",
        providerName: "OpenRouter",
        reasoningLevels: ["off"],
      },
    ];
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
    ]);
    api.listModels.mockResolvedValue({
      ...catalog,
      models,
      defaultModel: { provider: "openrouter", id: "first" },
    });
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    const select = container.querySelector<HTMLButtonElement>(
      ".onboarding-model-select > button",
    )!;
    expect(select.getAttribute("aria-label")).toBe("Default model: First");
    await act(async () => select.click());
    const menu = document.querySelector<HTMLDivElement>(".canvas-chip-menu")!;
    expect(menu.parentElement).toBe(document.body);
    expect(container.contains(menu)).toBe(false);
    const second = menu.querySelector<HTMLButtonElement>(
      '[role="option"]:last-child',
    )!;
    expect(second.textContent).toContain("Second");
    await act(async () => second.click());
    expect(document.querySelector(".canvas-chip-menu")).toBeNull();
    expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    expect(select.getAttribute("aria-label")).toBe("Default model: Second");
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledWith({
      model: models[1],
      reasoningLevel: "off",
    });
    expect(api.listModels).toHaveBeenCalledOnce();
  });

  it("lists connected, popular, and local providers first and removes More after revealing the rest", async () => {
    api.listProviders.mockResolvedValue(
      [
        { id: "anthropic", name: "Anthropic" },
        { id: "baseten", name: "Baseten", configured: true },
        { id: "cerebras", name: "Cerebras" },
        { id: "openrouter", name: "OpenRouter" },
      ].map((item) => ({ ...provider, ...item })),
    );
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    const rows = () =>
      [...container.querySelectorAll('.onboarding-picker [role="group"]')].map(
        (row) => row.getAttribute("aria-label"),
      );
    expect(rows()).toEqual([
      "Baseten",
      "Anthropic",
      "OpenRouter",
      "Ollama",
      "LM Studio",
    ]);
    await act(async () => button("More providers (1)").click());
    expect(rows()).toEqual([
      "Baseten",
      "Anthropic",
      "OpenRouter",
      "Ollama",
      "LM Studio",
      "Cerebras",
    ]);
    expect(container.querySelector(".onboarding-more-providers")).toBeNull();
    await fillInput("Search providers…", "cere");
    expect(rows()).toEqual(["Cerebras"]);
    expect(container.textContent).not.toContain("More providers");
    await fillInput("Search providers…", "");
    expect(rows()).toEqual([
      "Baseten",
      "Anthropic",
      "OpenRouter",
      "Ollama",
      "LM Studio",
      "Cerebras",
    ]);
    expect(container.querySelector(".onboarding-more-providers")).toBeNull();
  });

  it("retries failed authorization and lets users return to enter without a model", async () => {
    const finish = vi.fn().mockResolvedValue(undefined);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
    );
    await act(async () => providerButton("OpenRouter", "API key").click());
    await event({ type: "error", error: "Sign-in failed" } as Omit<
      ModelAuthEvent,
      "id" | "operationId"
    >);
    expect(container.textContent).toContain("Sign-in failed");
    await act(async () => button("Retry").click());
    expect(api.startModelProviderLogin).toHaveBeenCalledTimes(2);
    await act(async () => stepButton("connect").click());
    expect(api.cancelModelAuth).toHaveBeenCalledWith("operation");
    await act(async () => button("Skip for now").click());
    expect(finish).toHaveBeenCalledWith("skipped");
  });

  it("keeps catalog failures recoverable", async () => {
    api.listModels.mockRejectedValueOnce(new Error("Catalog unavailable"));
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    expect(container.textContent).toContain("Catalog unavailable");
    await act(async () => button("Retry").click());
    expect(container.textContent).not.toContain("Catalog unavailable");
    expect(providerButton("OpenRouter", "API key")).toBeDefined();
  });

  it("allows entering the studio when the model catalog cannot load", async () => {
    const finish = vi.fn().mockResolvedValue(undefined);
    api.listModels.mockRejectedValueOnce(new Error("Catalog unavailable"));
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
    );
    expect(container.textContent).toContain("Catalog unavailable");
    await act(async () => button("Skip for now").click());
    expect(finish).toHaveBeenCalledWith("skipped");
  });

  it("opens the shared form inline and returns without changing the main step", async () => {
    const step = vi.fn(),
      finish = vi.fn();
    await showConnection(
      <Onboarding step="connect" onStepChange={step} onFinish={finish} />,
    );
    await openCustomProvider();
    expect(container.textContent).not.toContain("Enter studio");
    expect(
      container.querySelector('section[aria-label="Custom provider"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector(".ui-backdrop")).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('input[placeholder="My provider"]'),
    );
    await act(async () => stepButton("connect").click());
    expect(container.querySelector("h1")?.textContent).toBe("Connect AI");
    expect(step).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });

  it("refreshes language models after adding a custom provider without finishing automatically", async () => {
    const finish = vi.fn().mockResolvedValue(undefined);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
    );
    await openCustomProvider();
    await fillCustomProvider();
    await act(async () => button("Connect").click());
    expect(container.textContent).toContain(
      "The service lists 1 model. Choose the ones to use.",
    );
    await act(async () =>
      container
        .querySelector<HTMLInputElement>(".custom-provider-pick-row input")!
        .click(),
    );
    api.listModels.mockResolvedValue({
      ...catalog,
      models: [
        {
          provider: customProvider.id,
          id: "test-model",
          name: "Test model",
          reasoningLevels: ["off"],
        },
      ],
    });
    await act(async () => button("Add 1 model").click());
    expect(api.saveCustomProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Test provider",
        baseUrl: customProvider.baseUrl,
        authentication: "none",
        models: customProvider.models.map((model) => ({
          ...model,
          automaticFields: [
            "contextWindow",
            "maxTokens",
            "reasoning",
            "supportsImages",
          ],
        })),
        hiddenModelIds: [],
      }),
      undefined,
    );
    expect(container.querySelector('[aria-label="Default model"]')).toBeNull();
    expect(finish).not.toHaveBeenCalled();
    await act(async () => button("Enter studio").click());
    expect(finish).toHaveBeenCalledWith("completed");
  });

  it("keeps save failures recoverable and prevents leaving while saving", async () => {
    const save = deferred<CustomProviderDetails>();
    api.saveCustomProvider.mockReturnValueOnce(save.promise);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await openCustomProvider();
    await fillCustomProvider();
    await act(async () => button("Connect").click());
    await act(async () => button("Add provider").click());
    expect(stepButton("welcome").disabled).toBe(true);
    expect(stepButton("connect").disabled).toBe(true);
    await act(async () => stepButton("welcome").click());
    expect(button("Back").disabled).toBe(true);
    await act(async () =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(container.querySelector("h1")?.textContent).toBe(
      "Add custom provider",
    );
    await act(async () => save.reject(new Error("Could not save provider")));
    expect(container.textContent).toContain("Could not save provider");
    expect(stepButton("welcome").disabled).toBe(false);
    expect(stepButton("connect").disabled).toBe(false);
    expect(container.textContent).toContain("The service lists 1 model.");
    api.saveCustomProvider.mockResolvedValueOnce(customProvider);
    await act(async () => button("Add provider").click());
    expect(api.saveCustomProvider).toHaveBeenCalledTimes(2);
    expect(container.querySelector("h1")?.textContent).toBe("Connect AI");
  });

  it("aborts pending model discovery when returning from the inline form", async () => {
    const discovery = deferred<{ models: CustomProviderDetails["models"] }>();
    api.discoverCustomProviderModels.mockReturnValue(discovery.promise);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await openCustomProvider();
    await fillCustomProvider();
    await act(async () => button("Connect").click());
    const signal = api.discoverCustomProviderModels.mock
      .calls[0]![1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await act(async () => button("Cancel").click());
    expect(signal.aborted).toBe(true);
    await act(async () => discovery.resolve({ models: customProvider.models }));
    expect(container.querySelector("h1")?.textContent).toBe("Connect AI");
    expect(api.saveCustomProvider).not.toHaveBeenCalled();
  });

  it("counts a typed model ID without its own Add, after choosing from the list", async () => {
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await openCustomProvider();
    await fillCustomProvider();
    await act(async () => button("Connect").click());
    await act(async () =>
      container
        .querySelector<HTMLInputElement>(".custom-provider-pick-row input")!
        .click(),
    );
    await fillInput("Not listed? Enter a model ID", "typed-model");
    await act(async () => button("Add 2 models").click());
    expect(api.saveCustomProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        models: [
          expect.objectContaining({
            id: "typed-model",
            name: "typed-model",
            usages: { language: true },
          }),
          expect.objectContaining({ id: "test-model" }),
        ],
        hiddenModelIds: [],
      }),
      undefined,
    );
  });

  it("lets models be typed when the service's list can't be read", async () => {
    api.discoverCustomProviderModels.mockRejectedValueOnce(
      new Error("The service refused the key."),
    );
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await openCustomProvider();
    await fillCustomProvider();
    await act(async () => button("Connect").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "The service refused the key.",
    );
    expect(api.saveCustomProvider).not.toHaveBeenCalled();
    await act(async () => button("Enter models yourself").click());
    expect(container.textContent).toContain(
      "The service didn't list any models.",
    );
    await fillInput("Model ID from your provider", "my-model");
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[aria-label="Model ID"]')!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
    });
    expect(
      container.querySelector(".custom-provider-pick-row")?.textContent,
    ).toContain("my-model");
    await act(async () => button("Add 1 model").click());
    expect(api.saveCustomProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        models: [
          expect.objectContaining({
            id: "my-model",
            usages: { language: true },
          }),
        ],
        hiddenModelIds: [],
      }),
      undefined,
    );
  });

  it("retains the modal presentation for provider settings", async () => {
    const close = vi.fn();
    await act(async () =>
      root.render(
        <CustomProviderDialog
          settings={customProvider}
          onClose={close}
          onSaved={vi.fn()}
        />,
      ),
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(container.contains(dialog)).toBe(false);
    expect(document.querySelector(".ui-backdrop")).not.toBeNull();
    expect(
      dialog.querySelector<HTMLInputElement>('input[placeholder="My provider"]')
        ?.value,
    ).toBe("Test provider");
    await act(async () =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("two-step setup with coding agents", () => {
  const nativeModel = {
    provider: "codex-cli",
    providerName: "Codex",
    id: "native-test",
    name: "Native model",
    reasoningLevels: [],
    nativeReasoningLevels: ["low", "balanced-custom"],
  } satisfies AgentModelCatalog["models"][number];
  const codex = {
    id: "codex-cli",
    name: "Codex",
    enabled: false,
    installed: true,
    auth: { status: "signed-in", billing: "subscription" },
    autoContinue: true,
    permissionMode: ":workspace",
    diagnostics: [],
  } satisfies import("../src/shared/agent-runtimes.js").AgentRuntimeStatus;

  it("finishes with an installed CLI alone and enters the studio directly", async () => {
    const finish = vi.fn().mockResolvedValue(undefined);
    function Flow() {
      const [step, setStep] = useState<OnboardingStep>("welcome");
      return (
        <Onboarding
          step={step}
          onStepChange={async (next) => setStep(next)}
          onFinish={finish}
        />
      );
    }
    api.listAgentRuntimes.mockResolvedValue([codex]);
    api.updateAgentRuntime.mockImplementation(async () => {
      api.listAgentRuntimes.mockResolvedValue([{ ...codex, enabled: true }]);
      api.listModels.mockResolvedValue({ ...catalog, models: [nativeModel] });
      return { ...codex, enabled: true };
    });
    api.updateAgentDefaults.mockImplementation(
      async ({ model, nativeReasoningLevel }) => {
        api.listModels.mockResolvedValue({
          ...catalog,
          models: [nativeModel],
          defaultModel: model,
          defaultNativeReasoningLevel: nativeReasoningLevel,
        });
      },
    );
    await act(async () => root.render(<Flow />));
    expect(
      container.querySelectorAll(".onboarding-progress > button"),
    ).toHaveLength(2);
    await act(async () => button("Continue").click());
    expect(api.updateAgentRuntime).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Enter studio");
    expect(container.querySelector('[aria-label="Default model"]')).toBeNull();
    expect(
      container.querySelector('section[aria-label="Detected on this device"]'),
    ).not.toBeNull();
    await chooseInstalledAgent("Codex");
    expect(api.updateAgentRuntime).toHaveBeenCalledWith("codex-cli", {
      enabled: true,
    });
    expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    expect(api.listModels).toHaveBeenCalledWith({ agentRuntimes: true });
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledWith({
      model: nativeModel,
      nativeReasoningLevel: "low",
    });
    expect(finish).toHaveBeenCalledWith("completed");
  });

  it("saves native effort without sending the built-in reasoning enum", async () => {
    api.listModels.mockResolvedValue({
      ...catalog,
      models: [nativeModel],
      defaultNativeReasoningLevel: "balanced-custom",
    });
    api.listAgentRuntimes.mockResolvedValue([{ ...codex, enabled: true }]);
    const finish = vi.fn().mockResolvedValue(undefined);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
      "Codex",
    );
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledWith({
      model: nativeModel,
      nativeReasoningLevel: "balanced-custom",
    });
    expect(api.updateAgentDefaults.mock.calls[0]![0]).not.toHaveProperty(
      "reasoningLevel",
    );
    expect(finish).toHaveBeenCalledWith("completed");
  });

  it("shows a plugin agent's own icon, not OhMyGame's", async () => {
    const agy = { ...codex, id: "agent.ohmygame.antigravity-cli.agy", name: "Antigravity CLI", iconRevision: "1" } as unknown as typeof codex;
    const plain = { ...codex, id: "agent.acme.plain.cli", name: "Plain CLI" } as unknown as typeof codex;
    api.listAgentRuntimes.mockResolvedValue([codex, agy, plain]);
    api.readPluginAgentIcon.mockResolvedValue(new Blob(["<svg/>"], { type: "image/svg+xml" }));
    vi.stubGlobal("URL", Object.assign(Object.create(URL), URL, { createObjectURL: () => "blob:agy-icon", revokeObjectURL: () => {} }));
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await act(async () => {});
    expect(api.readPluginAgentIcon).toHaveBeenCalledWith(agy.id);
    expect(rowMainButton("Antigravity CLI").querySelector("img")?.getAttribute("src")).toBe("blob:agy-icon");
    // Without an icon of its own, an agent shows a terminal rather than OhMyGame's mark.
    expect(rowMainButton("Plain CLI").querySelector("img")).toBeNull();
    expect(rowMainButton("Plain CLI").querySelector(".settings-provider-mark svg")).not.toBeNull();
  });

  it("keeps provider setup available while CLI discovery is slow or fails", async () => {
    const scan = deferred<(typeof codex)[]>();
    api.listAgentRuntimes.mockReturnValue(scan.promise);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    expect(providerButton("OpenRouter", "API key").disabled).toBe(false);
    await act(async () => scan.reject(new Error("Discovery unavailable")));
    expect(container.textContent).toContain("Discovery unavailable");
    expect(providerButton("OpenRouter", "API key").disabled).toBe(false);
    api.listAgentRuntimes.mockResolvedValue([codex]);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Rescan"]')!
        .click(),
    );
    expect(rowMainButton("Codex")).toBeDefined();
    expect(container.textContent).not.toContain("Discovery unavailable");
    expect(api.updateAgentRuntime).not.toHaveBeenCalled();
    // A later refresh that fails keeps the agents and offers the scan again.
    api.listAgentRuntimes.mockRejectedValueOnce(
      new Error("Discovery unavailable"),
    );
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(rowMainButton("Codex")).toBeDefined();
    expect(container.querySelector('[aria-label="Rescan"]')).not.toBeNull();
  });

  it.each(["failed", "pending"])(
    "keeps CLI models usable when the provider list is %s",
    async (failure) => {
      api.listProviders.mockImplementation(() =>
        failure === "failed"
          ? Promise.reject(new Error("Provider list unavailable"))
          : new Promise(() => {}),
      );
      api.listModels.mockResolvedValue({ ...catalog, models: [nativeModel] });
      api.listAgentRuntimes.mockResolvedValue([{ ...codex, enabled: true }]);
      const finish = vi.fn().mockResolvedValue(undefined);
      await showConnection(
        <Onboarding step="connect" onStepChange={vi.fn()} onFinish={finish} />,
        "Codex",
      );
      expect(button("Enter studio").disabled).toBe(false);
      await act(async () => button("Enter studio").click());
      expect(finish).toHaveBeenCalledWith("completed");
      expect(api.updateAgentDefaults).toHaveBeenCalledWith({
        model: nativeModel,
        nativeReasoningLevel: "low",
      });
    },
  );

  it.each(["Check again", "focus"])(
    "uses a selected CLI after sign-in via %s without reselecting it",
    async (completion) => {
      let runtime = {
        ...codex,
        auth: { status: "signed-out", billing: "unknown" },
      };
      api.listAgentRuntimes.mockImplementation(async () => [runtime]);
      api.loginAgentRuntime.mockResolvedValue({ command: "codex login" });
      api.updateAgentRuntime.mockImplementation(async (_id, change) => {
        runtime = { ...runtime, ...change };
        return runtime;
      });
      api.recheckAgentRuntime.mockImplementation(async () => {
        runtime = { ...runtime, auth: codex.auth };
        api.listModels.mockResolvedValue({ ...catalog, models: [nativeModel] });
        return runtime;
      });
      await showConnection(
        <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
      );
      await chooseInstalledAgent("Codex");
      expect(container.textContent).toContain("codex login");
      expect(api.updateAgentRuntime).toHaveBeenCalledExactlyOnceWith(
        "codex-cli",
        { enabled: true },
      );
      await act(async () => {
        if (completion === "focus") window.dispatchEvent(new Event("focus"));
        else button("Check again").click();
      });
      expect(api.recheckAgentRuntime).toHaveBeenCalledWith("codex-cli");
      expect(rowMainButton("Codex").getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).not.toContain("codex login");
      expect(button("Enter studio").disabled).toBe(false);
      expect(api.updateAgentRuntime).toHaveBeenCalledOnce();
      expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    },
  );

  it.each(["enable", "sign-in"])(
    "retries a selected CLI's failed %s without reopening the choices",
    async (failure) => {
      const runtime = { ...codex, auth: { status: "signed-out" } };
      api.listAgentRuntimes.mockResolvedValue([runtime]);
      api.updateAgentRuntime.mockResolvedValue({ ...runtime, enabled: true });
      api.loginAgentRuntime.mockResolvedValue({ command: "codex login" });
      if (failure === "enable")
        api.updateAgentRuntime.mockRejectedValueOnce(
          new Error("Could not connect"),
        );
      else
        api.loginAgentRuntime.mockRejectedValueOnce(
          new Error("Could not connect"),
        );
      await showConnection(
        <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
      );
      await chooseInstalledAgent("Codex");
      expect(container.textContent).toContain("Could not connect");
      expect(rowMainButton("Codex").getAttribute("aria-pressed")).toBe("true");
      await act(async () => providerButton("Codex", "Sign in").click());
      expect(container.textContent).toContain("codex login");
      expect(container.textContent).not.toContain("Could not connect");
      expect(api.loginAgentRuntime).toHaveBeenCalledTimes(
        failure === "sign-in" ? 2 : 1,
      );
      expect(api.updateAgentRuntime).toHaveBeenCalledTimes(
        failure === "enable" ? 2 : 1,
      );
    },
  );

  it("offers a CLI sign-in link to copy when the browser cannot open", async () => {
    const runtime = { ...codex, auth: { status: "signed-out" } };
    const url = "https://auth.openai.com/codex/device";
    api.listAgentRuntimes.mockResolvedValue([runtime]);
    api.updateAgentRuntime.mockResolvedValue({ ...runtime, enabled: true });
    api.loginAgentRuntime.mockResolvedValue({ url });
    const openExternal = vi.fn(async () => {
      throw new Error("Failed to open: no application is associated (0x483)");
    });
    Object.defineProperty(window, "ohMyGameDesktop", {
      configurable: true,
      value: { openExternal },
    });
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await chooseInstalledAgent("Codex");

    expect(openExternal).toHaveBeenCalledWith(url);
    const alert = container.querySelector(
      ".onboarding-agent-login[role=alert]",
    );
    expect(alert?.textContent).toContain("Couldn’t open your browser.");
    expect(alert?.querySelector("code")?.textContent).toBe(url);
    expect(container.textContent).not.toContain("0x483");
    expect(button("Copy link")).toBeTruthy();
  });

  it("switches cleanly between an installed CLI and a connected model provider while keeping each source's models", async () => {
    const builtIn = {
      ...nativeModel,
      provider: "openrouter",
      providerName: "OpenRouter",
      id: "chat",
      name: "Chat",
      reasoningLevels: ["off"] as const,
    };
    const models = [
      nativeModel,
      { ...nativeModel, id: "second", name: "Second native model" },
      builtIn,
    ];
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
    ]);
    api.listAgentRuntimes.mockResolvedValue([{ ...codex, enabled: true }]);
    api.listModels.mockResolvedValue({
      ...catalog,
      models,
      defaultModel: models[1],
    });
    api.updateAgentDefaults.mockImplementation(async ({ model }) => {
      api.listModels.mockResolvedValue({
        ...catalog,
        models,
        defaultModel: model,
      });
    });
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    expect(rowMainButton("Codex").getAttribute("aria-pressed")).toBe("true");
    // Screen readers hear the status along with the name.
    expect(
      rowMainButton("Codex")
        .getAttribute("aria-describedby")!
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent)
        .join(" "),
    ).toContain("Ready");
    expect(container.querySelector(".onboarding-picker")).not.toBeNull();
    expect(container.querySelector(".onboarding-ready")?.textContent).toContain(
      "Second native model",
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(".onboarding-model-select > button")!
        .click(),
    );
    const menu = document.querySelector(".canvas-chip-menu")!;
    expect(menu.textContent).toContain("Second native model");
    expect(menu.textContent).not.toContain("Chat");
    await act(async () =>
      menu.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
    await act(async () => rowMainButton("OpenRouter").click());
    expect(container.querySelector(".onboarding-ready")?.textContent).toContain(
      "Chat",
    );
    expect(
      container.querySelector(".onboarding-ready")?.textContent,
    ).not.toContain("Native");
    await chooseInstalledAgent("Codex");
    await act(async () => api.notifyAgentModelsChanged());
    expect(container.querySelector(".onboarding-ready")?.textContent).toContain(
      "Second native model",
    );
    await act(async () => rowMainButton("OpenRouter").click());
    expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    await act(async () => button("Enter studio").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledWith({
      model: builtIn,
      reasoningLevel: "off",
    });
  });

  it("retries a failed native default save without enabling the CLI again", async () => {
    api.listAgentRuntimes.mockResolvedValue([codex]);
    api.updateAgentRuntime.mockImplementation(async () => {
      api.listModels.mockResolvedValue({ ...catalog, models: [nativeModel] });
      api.listAgentRuntimes.mockResolvedValue([{ ...codex, enabled: true }]);
      return { ...codex, enabled: true };
    });
    api.updateAgentDefaults.mockRejectedValueOnce(
      new Error("Native default failed"),
    );
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await chooseInstalledAgent("Codex");
    await act(async () => button("Enter studio").click());
    expect(container.textContent).toContain("Native default failed");
    await act(async () => button("Retry").click());
    expect(api.updateAgentDefaults).toHaveBeenCalledTimes(2);
    expect(api.updateAgentRuntime).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Native default failed");
  });

  it("tucks uninstalled CLIs into a disclosure and requires a model from the selected agent before continuing", async () => {
    const builtIn = {
      ...nativeModel,
      provider: "openrouter",
      providerName: "OpenRouter",
    };
    api.listProviders.mockResolvedValue([
      { ...provider, configured: true, status: "connected" },
    ]);
    api.listModels.mockResolvedValue({
      ...catalog,
      models: [builtIn],
      defaultModel: builtIn,
    });
    api.listAgentRuntimes.mockResolvedValue([{ ...codex, installed: false }]);
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    expect(
      container.querySelector('section[aria-label="Detected on this device"]'),
    ).toBeNull();
    expect(button("Enter studio").disabled).toBe(false);
    await openUninstalledDisclosure();
    api.recheckAgentRuntime.mockResolvedValue({ ...codex, installed: false });
    await act(async () => providerButton("Codex", "Check again").click());
    expect(container.textContent).not.toContain("Enter studio");
    expect(container.querySelector(".onboarding-ready")).toBeNull();
    expect(api.updateAgentRuntime).not.toHaveBeenCalled();
    expect(api.updateAgentDefaults).not.toHaveBeenCalled();
    await act(async () => rowMainButton("OpenRouter").click());
    expect(button("Enter studio").disabled).toBe(false);
  });

  it("opens the installation guide only from its explicit action and promotes the CLI on recheck", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const installUrl = "https://developers.openai.com/codex/cli";
    api.listAgentRuntimes.mockResolvedValue([
      {
        ...codex,
        installed: false,
        diagnostics: [
          {
            code: "not-installed",
            message: "Not installed",
            command: installUrl,
          },
        ],
      },
    ]);
    api.recheckAgentRuntime.mockImplementation(async () => {
      api.listAgentRuntimes.mockResolvedValue([codex]);
      return codex;
    });
    api.updateAgentRuntime.mockImplementation(async () => {
      const installed = { ...codex, enabled: true };
      api.listAgentRuntimes.mockResolvedValue([installed]);
      api.listModels.mockResolvedValue({ ...catalog, models: [nativeModel] });
      return installed;
    });
    await showConnection(
      <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
    );
    await openUninstalledDisclosure();
    expect(open).not.toHaveBeenCalled();
    expect(api.loginAgentRuntime).not.toHaveBeenCalled();
    expect(api.updateAgentRuntime).not.toHaveBeenCalled();
    await act(async () =>
      providerButton("Codex", "Installation guide").click(),
    );
    expect(open).toHaveBeenCalledExactlyOnceWith(
      installUrl,
      "_blank",
      "noopener,noreferrer",
    );
    await act(async () => providerButton("Codex", "Check again").click());
    expect(api.recheckAgentRuntime).toHaveBeenCalledWith("codex-cli");
    expect(
      container.querySelector('section[aria-label="Detected on this device"]'),
    ).not.toBeNull();
    expect(api.updateAgentRuntime).toHaveBeenCalledExactlyOnceWith(
      "codex-cli",
      { enabled: true },
    );
    expect(button("Enter studio").disabled).toBe(false);
  });

  it("polls a slow CLI catalog while retaining a usable provider model", async () => {
    vi.useFakeTimers();
    try {
      const builtIn = {
        ...nativeModel,
        provider: "openrouter",
        providerName: "OpenRouter",
        reasoningLevels: ["off"] as const,
      };
      api.listModels
        .mockResolvedValueOnce({
          ...catalog,
          models: [builtIn],
          loadingRuntimes: ["codex-cli"],
        })
        .mockResolvedValue({
          ...catalog,
          models: [builtIn, nativeModel],
          defaultModel: nativeModel,
        });
      await showConnection(
        <Onboarding step="connect" onStepChange={vi.fn()} onFinish={vi.fn()} />,
      );
      expect(button("Enter studio").disabled).toBe(false);
      expect(container.textContent).toContain("Checking coding agent models");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(
        container.querySelector(".onboarding-ready")?.textContent,
      ).toContain("Native model");
      expect(container.textContent).not.toContain(
        "Checking coding agent models",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("onboarding navigation state", () => {
  let state: ReturnType<typeof useOnboarding>;
  function Harness({ eligible = true }: { eligible?: boolean }) {
    state = useOnboarding(eligible);
    return null;
  }

  it("reads the persisted connection step and keeps explicit writes ahead of stale reads", async () => {
    const read = deferred<OnboardingState>();
    api.getOnboardingState.mockReturnValue(read.promise);
    await act(async () => root.render(<Harness />));
    await act(async () => state.save({ status: "skipped", step: "connect" }));
    await act(async () =>
      read.resolve({ version: 1, status: "pending", step: "connect" }),
    );
    expect(state.state?.status).toBe("skipped");
    await act(async () => root.render(null));
    api.getOnboardingState.mockResolvedValue({
      version: 1,
      status: "pending",
      step: "connect",
    });
    await act(async () => root.render(<Harness />));
    expect(state.state?.step).toBe("connect");
  });

  it("leaves project routes alone and reopens from settings without resetting saved state immediately", async () => {
    await act(async () => root.render(<Harness eligible={false} />));
    expect(api.getOnboardingState).not.toHaveBeenCalled();
    await act(async () => state.open());
    expect(state.replaying).toBe(true);
    expect(state.state).toEqual(INITIAL_ONBOARDING_STATE);
    expect(api.updateOnboardingState).not.toHaveBeenCalled();
    // Moving on during a replay isn't saved, so closing it leaves Home as it was.
    await act(async () => state.changeStep("connect"));
    expect(state.state?.step).toBe("connect");
    expect(api.updateOnboardingState).not.toHaveBeenCalled();
    await act(async () => state.close());
    expect(state.replaying).toBe(false);
    await act(async () => state.open());
    await act(async () => state.save({ status: "skipped", step: "welcome" }));
    expect(state.replaying).toBe(false);
  });
});

async function loadHomeApp() {
  vi.doMock(path.resolve("src/renderer/home.tsx"), () => ({
    Home: () => <main>Studio</main>,
  }));
  vi.doMock(path.resolve("src/renderer/page-frame.tsx"), () => ({
    PageFrame: ({ children }: { children: ReactNode }) => (
      <div className="page-frame">{children}</div>
    ),
  }));
  vi.doMock(
    path.resolve("src/renderer/app-navigation.ts"),
    async (original) => ({
      ...(await original<typeof import("../src/renderer/app-navigation.js")>()),
      useAppNavigation: () => ({ route: { page: "home" }, navigate: vi.fn() }),
    }),
  );
  return (await import("../src/renderer/app.js")).App;
}

it("waits for setup state without text and retries a failed read", async () => {
  const App = await loadHomeApp();
  let failRead!: (cause: Error) => void;
  api.getOnboardingState.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      failRead = reject;
    }),
  );
  await act(async () => root.render(<App />));
  expect(
    container.querySelector(".page-frame .onboarding-pending"),
  ).not.toBeNull();
  expect(container.textContent).toBe("");

  await act(async () => failRead(new Error("Setup read failed")));
  expect(container.querySelector(".page-frame")).toBeNull();
  expect(container.textContent).toContain("Setup read failed");

  api.getOnboardingState.mockResolvedValue({
    version: 1,
    status: "completed",
    step: "connect",
  });
  await act(async () => button("Retry").click());
  expect(container.textContent).toBe("Studio");
});

it("opens the interactive studio directly once setup state finishes saving", async () => {
  const App = await loadHomeApp();
  api.getOnboardingState.mockResolvedValue({
    version: 1,
    status: "pending",
    step: "connect",
  });
  api.updateOnboardingState.mockRejectedValueOnce(
    new Error("Setup save failed"),
  );
  await act(async () => root.render(<App />));
  await act(async () => button("Skip for now").click());
  expect(container.textContent).toContain("Setup save failed");
  expect(container.textContent).not.toBe("Studio");
  await act(async () => button("Retry").click());
  expect(container.textContent).toBe("Studio");
});
