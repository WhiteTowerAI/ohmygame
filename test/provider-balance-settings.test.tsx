// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CustomProviderDetails, ProviderSummary } from "../src/shared/contracts.js";
import type { AgentRuntimeStatus } from "../src/shared/agent-runtimes.js";
import { defaultModel3DSettings } from "../src/shared/custom-models.js";

const api = { balance: vi.fn(), providers: vi.fn(), custom: vi.fn(), enabled: vi.fn(), remove: vi.fn(), market: vi.fn(), storePlugins: vi.fn(), everyProject: vi.fn(), agents: vi.fn(), updateAgent: vi.fn(), notify: vi.fn() };
vi.doMock(path.resolve("src/renderer/api.ts"), () => ({
  setProviderEnabled: api.enabled, model3DBalance: api.balance, listProviders: api.providers, getCustomProvider: api.custom, removeProvider: api.remove, readPluginMarket: api.market, listStorePlugins: api.storePlugins, setStorePluginEveryProject: api.everyProject, listAgentRuntimes: api.agents, updateAgentRuntime: api.updateAgent, notifyAgentModelsChanged: api.notify, MODELS_CHANGED_EVENT: "ohmygame-models-changed",
}));
vi.doMock(path.resolve("src/renderer/auth.tsx"), () => ({ useAuth: () => ({ state: { status: "signed-in", user: { id: "u", name: "Player" } }, openSignIn: vi.fn() }) }));
vi.doMock(path.resolve("src/renderer/provider-models.tsx"), () => ({ ProviderModels: ({ providerId }: { providerId: string }) => <div data-model-provider={providerId}>Models</div> }));
vi.doMock(path.resolve("src/renderer/custom-provider-model-list.tsx"), () => ({ CustomProviderModels: ({ settings }: { settings: { id: string } }) => <div data-model-provider={settings.id}>Models</div> }));
vi.doMock(path.resolve("src/renderer/plugin-media-models.tsx"), () => ({ PluginMediaModels: () => <div>Plugin models</div> }));
vi.doMock(path.resolve("src/renderer/media-model-defaults.tsx"), () => ({ GlobalMediaModelDefaults: () => <section aria-label="Default models" /> }));
const { ModelsSettings } = await import("../src/renderer/models-settings.js");

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.balance.mockResolvedValue({ balance: 10 });
  api.market.mockResolvedValue({ status: "ready", plugins: [], blocked: [] });
  api.agents.mockResolvedValue([]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const provider = (id: string, custom = false): ProviderSummary => ({ id, name: id, configured: true, status: "connected", capabilities: ["3d"], methods: [{ type: "api_key", label: "API key" }], custom });
const render = (value: ProviderSummary) => act(async () => root.render(<ModelsSettings view={{ page: "provider", provider: value }} onViewChange={() => {}} onOpenAgents={() => {}} />));

it.each(["meshy", "tripo"])("shows %s account credits with a stable connection ID", async (id) => {
  await render(provider(id));
  expect(api.balance).toHaveBeenCalledWith({ provider: id, id: "connection" });
  expect(container.querySelector('[aria-label="API balance"]')?.textContent).toContain("10 credits");
});

it("keeps Hyper3D's free daily quota separate from its API-key balance", async () => {
  const hyper3d = provider("hyper3d");
  api.providers.mockResolvedValue([hyper3d, { ...provider("cloud-hyper3d"), cloud: { userId: "u", availability: "ready", quota: {
    unit: "credits", personal: { remaining: 3, limit: 5, reserved: 0, resetsAt: "2026-10-12T00:00:00Z" },
  } } }]);
  await render(hyper3d);
  expect(container.querySelector('[aria-label="Daily quota"]')?.textContent).toContain("3 / 5 credits");
  expect(container.querySelector('[aria-label="API balance"]')?.textContent).toContain("10 credits");
  expect(api.balance).toHaveBeenCalledWith({ provider: "hyper3d", id: "connection" });
});

it("opens the free cloud model settings after the native Hyper3D connection retires", async () => {
  const cloud = { ...provider("cloud-hyper3d"), managed: "free_cloud" as const };
  api.providers.mockResolvedValue([cloud]);
  api.enabled.mockResolvedValue({ ...cloud, enabled: false });
  await render(cloud);
  expect(container.querySelector("[data-model-provider]")?.getAttribute("data-model-provider")).toBe(cloud.id);
  expect(api.balance).not.toHaveBeenCalled();
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
  expect(toggle).toBeTruthy();
  await act(async () => toggle!.click());
  expect(api.enabled).toHaveBeenCalledWith("cloud-hyper3d", false);
});

it("deduplicates custom balances while keeping distinct model-level endpoints separate", async () => {
  const modelFields = { api: "openai-completions", contextWindow: 4096, maxTokens: 1024, reasoning: false, supportsImages: false };
  const details: CustomProviderDetails = { id: "studio", name: "Studio", baseUrl: "https://studio.test/v3", api: "openai-completions", authentication: "none", modelConfigurationVersion: 2, hiddenModelIds: ["first"], models: [
    { ...modelFields, id: "first", name: "First", usages: { "3d": defaultModel3DSettings("standard", "tripo") } },
    { ...modelFields, id: "second", name: "Second", usages: { "3d": { ...defaultModel3DSettings("standard", "tripo"), baseUrl: "https://studio.test/v3/" } } },
    { ...modelFields, id: "other", name: "Other account", usages: { "3d": { ...defaultModel3DSettings("standard", "tripo"), baseUrl: "https://other.test/v3" } } },
  ] };
  api.custom.mockResolvedValue(details);
  await render(provider("studio", true));
  expect(api.balance).toHaveBeenCalledTimes(2);
  expect(api.balance).toHaveBeenCalledWith({ provider: "studio", id: "first" });
  expect(api.balance).toHaveBeenCalledWith({ provider: "studio", id: "other" });
  expect(container.querySelector('[aria-label="API balance · First"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="API balance · Other account"]')).not.toBeNull();
});


it("suspends provider checks while hidden and reconciles missed changes on return", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    const hyper3d = provider("hyper3d");
    api.providers.mockResolvedValue([hyper3d]);
    await render(hyper3d);
    const initial = api.providers.mock.calls.length;
    hidden.mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("ohmygame-models-changed"));
      await vi.advanceTimersByTimeAsync(65_000);
    });
    expect(api.providers).toHaveBeenCalledTimes(initial);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(api.providers).toHaveBeenCalledTimes(initial + 1);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(api.providers).toHaveBeenCalledTimes(initial + 2);
  } finally { hidden.mockRestore(); vi.useRealTimers(); }
});


it("shows declared plugin credits without requiring a processing model", async () => {
  const value: ProviderSummary = { ...provider("plugin.acme.mesh.hosted"), plugin: { id: "acme/mesh", name: "Mesh", model3dBalance: true } };
  api.providers.mockResolvedValue([value]);
  api.balance.mockResolvedValue({ balance: 0, frozen: 2.5 });
  await render(value);
  expect(api.balance).toHaveBeenCalledTimes(1);
  expect(api.balance).toHaveBeenCalledWith({ provider: value.id, id: "connection" });
  expect(container.querySelector('[aria-label="API balance"]')?.textContent).toContain("0 credits");
  expect(container.textContent).toContain("2.5 credits frozen");
});

it.each(["undeclared", "disabled", "no-key"])("does not query plugin credits when %s", async state => {
  const value: ProviderSummary = { ...provider("plugin.acme.mesh.hosted"), configured: state !== "no-key", enabled: state !== "disabled",
    plugin: { id: "acme/mesh", name: "Mesh", ...(state !== "undeclared" ? { model3dBalance: true } : {}) } };
  api.providers.mockResolvedValue([value]);
  await render(value);
  expect(api.balance).not.toHaveBeenCalled();
  expect(container.querySelector('[aria-label="API balance"]')).toBeNull();
});

it("offers a connection's actions on right-click, and deletes it there after asking", async () => {
  const meshy = { ...provider("meshy"), enabled: true };
  api.providers.mockResolvedValue([meshy, { ...provider("cloud-hyper3d"), managed: "free_cloud" as const, cloud: { userId: "u", availability: "ready" } } as ProviderSummary]);
  api.enabled.mockResolvedValue({ ...meshy, enabled: false });
  const onViewChange = vi.fn();
  const list = () => act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={onViewChange} onOpenAgents={() => {}} />));
  const menuFor = async (name: string) => {
    const row = [...container.querySelectorAll(".settings-provider-row")].find((item) => item.querySelector(".settings-provider-name")?.textContent === name)!;
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    return [...document.querySelectorAll<HTMLButtonElement>(".ui-popover-menu [role^='menuitem']")];
  };
  await list();
  // OhMyGame's free models have no delete.
  expect((await menuFor("cloud-hyper3d")).map((item) => item.textContent)).toEqual(["Manage", "Enabled"]);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  let items = await menuFor("meshy");
  expect(items.map((item) => item.textContent)).toEqual(["Manage", "Enabled", "Delete"]);
  expect(items[1]!.getAttribute("aria-checked")).toBe("true");
  await act(async () => items[1]!.click());
  expect(api.enabled).toHaveBeenCalledWith("meshy", false);
  items = await menuFor("meshy");
  await act(async () => items[2]!.click());
  // It asks here, with its page's question, and stays on the list.
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Delete this provider's saved connection and settings?");
  api.providers.mockResolvedValue([]);
  await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Delete provider")!.click());
  expect(api.remove).toHaveBeenCalledWith("meshy");
  expect(onViewChange).not.toHaveBeenCalled();
  expect([...container.querySelectorAll(".settings-provider-name")].map((item) => item.textContent)).not.toContain("meshy");
});

it("lists each added provider in its group, first there, and all of them under Added, saying how they connect", async () => {
  const hosted: ProviderSummary = { ...provider("plugin.acme.mesh.hosted"), name: "Mesh Hosted", plugin: { id: "acme/mesh", name: "Mesh", keySetting: "apiKey" } };
  const local: ProviderSummary = { ...provider("plugin.acme.local.workflows"), name: "Local Workflows", configured: false, status: "not_configured", plugin: { id: "acme/local", name: "Local" } };
  const router: ProviderSummary = { ...provider("plugin.acme.router.chat"), name: "Router", capabilities: ["language"], plugin: { id: "acme/router", name: "Router", keySetting: "apiKey", gateway: true } };
  api.providers.mockResolvedValue([local, provider("meshy"), hosted, router, { ...provider("tripo"), configured: false, status: "not_configured" }, { ...provider("vercel-ai-gateway"), configured: false, status: "not_configured" }]);
  await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={() => {}} onOpenAgents={() => {}} />));
  const names = (group: Element) => [...group.querySelectorAll(".settings-provider-name")].map((item) => item.textContent);
  // Nothing leads the page: an added provider is in its group, ahead of the rest there.
  expect(container.querySelector('[aria-label="Added"]')).toBeNull();
  expect(names(container.querySelector('[aria-label="Popular providers"]')!)).toEqual(["meshy", "tripo"]);
  expect(names(container.querySelector('[aria-label="Model gateways"]')!)).toEqual(["Router", "vercel-ai-gateway"]);
  // More, closed, still shows what's added in it, by name.
  expect(container.querySelector(".settings-provider-more")?.getAttribute("aria-expanded")).toBe("false");
  expect(names(container.querySelector('[aria-label="More providers"]')!)).toEqual(["Local Workflows", "Mesh Hosted"]);
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === "Added 4")!.click());
  const added = container.querySelector('[aria-label="Added"]')!;
  const rows = [...added.querySelectorAll(".settings-provider-row")];
  expect(rows.map((row) => row.querySelector(".settings-provider-name")?.textContent)).toEqual(["meshy", "Mesh Hosted", "Router", "Local Workflows"]);
  expect(container.textContent).not.toContain("From plugins");
  expect(rows[1]!.querySelector(".settings-provider-description")?.textContent).toBe("API key");
  expect(rows[3]!.querySelector(".settings-provider-description")?.textContent).toBe("No key needed");
  // A gateway says so beside what it makes.
  expect([...rows[2]!.querySelectorAll(".settings-cap")].map((item) => item.textContent)).toEqual(["Gateway", "Language"]);
});

it("offers gateways in a group of their own, and the market's model services as rows to connect", async () => {
  const idle = (id: string, capabilities: ProviderSummary["capabilities"] = ["language"]): ProviderSummary => ({ ...provider(id), configured: false, status: "not_configured", capabilities });
  const listing = (id: string, displayName: string, providerKinds: ProviderSummary["capabilities"], categories: string[] = ["provider"]) => ({
    id, displayName, providerKinds, categories, version: "1.0.0", description: `${displayName}'s models`, asks: [], adds: { providers: 1 }, sourceVerified: true, featured: false,
  });
  api.market.mockResolvedValue({ status: "ready", blocked: [], plugins: [
    listing("ohmygame/siliconflow-cn", "SiliconFlow", ["language", "image"], ["gateway", "provider"]),
    listing("acme/voices", "Voices", ["audio"]),
    // Hyper3D stays built in, so its plugin isn't offered beside it.
    listing("ohmygame/hyper3d", "Hyper3D plugin", ["3d"]),
    // A tool is no model service.
    { ...listing("acme/pixels", "Pixels", []), adds: { skills: 1 }, categories: ["art"] },
  ] });
  api.providers.mockResolvedValue([idle("vercel-ai-gateway"), idle("openai"), idle("openrouter", ["language", "image", "video"])]);
  await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={() => {}} onOpenAgents={() => {}} />));
  const names = (group: Element) => [...group.querySelectorAll(".settings-provider-name")].map((item) => item.textContent);
  const catalogue = container.querySelector('[aria-label="All providers"]')!;
  expect(names(catalogue.querySelector('[aria-label="Model gateways"]')!)).toEqual(["openrouter", "vercel-ai-gateway", "SiliconFlow"]);
  expect(names(catalogue.querySelector('[aria-label="Popular providers"]')!)).toEqual(["openai"]);
  await act(async () => catalogue.querySelector<HTMLButtonElement>(".settings-provider-more")!.click());
  expect(names(catalogue.querySelector('[aria-label="More providers"]')!)).toEqual(["Voices"]);
  expect(catalogue.textContent).not.toContain("Hyper3D plugin");
  expect(catalogue.textContent).not.toContain("Pixels");
  // A market row says what it does, and Connect opens its page to get it.
  const voices = [...catalogue.querySelectorAll(".settings-provider-row")].find((row) => row.textContent?.includes("Voices"))!;
  expect(voices.querySelector(".settings-provider-description")?.textContent).toBe("Voices's models");
  api.storePlugins.mockResolvedValue([]);
  await act(async () => voices.querySelector<HTMLButtonElement>("button")!.click());
  expect(window.location.hash).toBe("#/plugins/acme%2Fvoices");
  window.location.hash = "";
});

it("offers a vendor that now comes as a plugin as that plugin, once per plugin", async () => {
  const idle = (id: string): ProviderSummary => ({ ...provider(id), configured: false, status: "not_configured" });
  const listing = (id: string, displayName: string, providerKinds: ProviderSummary["capabilities"]) => ({ id, displayName, providerKinds, version: "1.0.0", description: "", asks: [], adds: {}, sourceVerified: true, featured: false });
  api.market.mockResolvedValue({ status: "ready", blocked: [], plugins: [listing("ohmygame/meshy", "Meshy", ["3d"]), listing("ohmygame/minimax", "MiniMax", ["video", "audio"]), listing("ohmygame/elevenlabs", "ElevenLabs", ["audio"])] });
  api.providers.mockResolvedValue([
    idle("meshy"), idle("minimax-video-cn"), idle("minimax-video-global"), provider("tripo"), idle("volcengine-tts"),
    // ElevenLabs's plugin is installed, so its provider is listed from it.
    idle("elevenlabs"), { ...idle("plugin.elevenlabs"), name: "ElevenLabs", plugin: { id: "ohmygame/elevenlabs", name: "ElevenLabs" } },
  ]);
  await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={() => {}} onOpenAgents={() => {}} />));
  const catalogue = container.querySelector('[aria-label="All providers"]')!;
  await act(async () => catalogue.querySelector<HTMLButtonElement>(".settings-provider-more")!.click());
  const rows = [...catalogue.querySelectorAll(".settings-provider-row")].map((row) => [row.querySelector(".settings-provider-name")?.textContent, row.querySelector("button")?.textContent]);
  expect(rows).toEqual(expect.arrayContaining([["Meshy", "Connect"], ["MiniMax", "Connect"], ["volcengine-tts", "Connect"]]));
  expect(rows.map(([name]) => name)).not.toEqual(expect.arrayContaining(["meshy"]));
  expect(rows.filter(([name]) => name === "MiniMax")).toHaveLength(1);
  expect(catalogue.textContent).not.toContain("minimax-video");
  expect(catalogue.textContent).not.toContain("elevenlabs");
  // A connection that is set up stays where it is.
  expect(rows.map(([name]) => name)).toContain("tripo");
  const minimax = [...catalogue.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label") === "Connect MiniMax")!;
  // It says how it connects, as a built-in one does, not that it is a plugin.
  expect(minimax.closest(".settings-provider-row")?.querySelector(".settings-provider-description")?.textContent).toBe("API key");
  // The app ships it off; Connect turns it on and opens its page for the key.
  api.storePlugins.mockResolvedValue([{ id: "ohmygame/minimax" }]);
  await act(async () => minimax.click());
  expect(api.everyProject).toHaveBeenCalledWith("ohmygame/minimax", true);
  expect(window.location.hash).toBe("#/plugins/ohmygame%2Fminimax");
  // One that isn't installed opens its page to install it.
  api.everyProject.mockClear();
  api.storePlugins.mockResolvedValue([]);
  window.location.hash = "";
  const meshy = [...catalogue.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label") === "Connect Meshy")!;
  await act(async () => meshy.click());
  expect(api.everyProject).not.toHaveBeenCalled();
  expect(window.location.hash).toBe("#/plugins/ohmygame%2Fmeshy");
  window.location.hash = "";
});

it("keeps the built-in vendors when the market can't be read", async () => {
  api.market.mockRejectedValue(new Error("offline"));
  api.providers.mockResolvedValue([{ ...provider("meshy"), configured: false, status: "not_configured" }]);
  await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={() => {}} onOpenAgents={() => {}} />));
  const catalogue = container.querySelector('[aria-label="All providers"]')!;
  expect(catalogue.textContent).toContain("meshy");
});

it("leads with default models once something is connected, then every provider, which it filters", async () => {
  const idle = (id: string): ProviderSummary => ({ ...provider(id), configured: false, status: "not_configured" });
  const show = () => act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={() => {}} onOpenAgents={() => {}} />));
  const sections = () => [...container.querySelectorAll("section[aria-label]")].map((section) => section.getAttribute("aria-label"));

  api.providers.mockResolvedValue([idle("meshy"), idle("tripo")]);
  await show();
  expect(sections()[0]).toBe("All providers");
  expect(sections()).not.toContain("Default models");
  expect(container.querySelector('[aria-label="All providers"] h2')?.textContent).toBe("Connect a provider to start");
  expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).not.toContain("Added 1");

  api.providers.mockResolvedValue([provider("meshy"), idle("tripo")]);
  await act(async () => root.unmount());
  root = createRoot(container);
  await show();
  const order = sections();
  expect(order.indexOf("Default models")).toBeLessThan(order.indexOf("All providers"));
  const catalogue = container.querySelector('[aria-label="All providers"]')!;
  expect(catalogue.querySelector("input")).not.toBeNull();
  expect(catalogue.textContent).toContain("tripo");
  expect(catalogue.textContent).toContain("meshy");

  // The kind from a link is used once.
  for (const [kind, shown] of [["audio", false], ["3d", true]] as const) {
    await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} link={{ kind }} onViewChange={() => {}} onOpenAgents={() => {}} />));
    const filtered = container.querySelector('[aria-label="All providers"]')!;
    expect(filtered.querySelector('[aria-selected="true"]')?.textContent).toBe(kind === "3d" ? "3D" : "Audio");
    expect(filtered.textContent?.includes("tripo")).toBe(shown);
  }
  await show();
  const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const selectedTab = () => tabs().find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent;
  expect(selectedTab()).toBe("All");
  await act(async () => tabs().find((tab) => tab.textContent === "3D")!.click());
  await act(async () => root.render(<ModelsSettings view={{ page: "provider", provider: provider("meshy") }} onViewChange={() => {}} onOpenAgents={() => {}} />));
  await show();
  expect(selectedTab()).toBe("3D");

  // Clicking Providers in Settings resets even when the visit had no kind in its URL.
  await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} link={{}} onViewChange={() => {}} onOpenAgents={() => {}} />));
  expect(selectedTab()).toBe("All");

  // Added goes with the last provider in it, and the list shows them all again.
  await act(async () => tabs().find((tab) => tab.textContent === "Added 1")!.click());
  api.providers.mockResolvedValue([idle("meshy"), idle("tripo")]);
  await act(async () => { window.dispatchEvent(new Event("ohmygame-models-changed")); });
  await vi.waitFor(() => expect(tabs().map((tab) => tab.textContent)).not.toContain("Added 1"));
  expect(selectedTab()).toBe("All");
  expect(container.querySelector('[aria-label="All providers"]')!.textContent).toContain("tripo");
});

it("finds more providers in Discover, at the section for the kind picked", async () => {
  api.providers.mockResolvedValue([{ ...provider("tripo"), configured: false, status: "not_configured" }]);
  await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={() => {}} onOpenAgents={() => {}} />));
  const browse = () => [...container.querySelectorAll(".settings-row")].find((row) => row.textContent?.includes("More from plugins"))!.querySelector("button")!;
  await act(async () => browse().click());
  expect(window.location.hash).toBe("#/plugins?section=models");
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === "Language")!.click());
  await act(async () => browse().click());
  expect(window.location.hash).toBe("#/plugins?section=models-language");
});

it("lists coding agents beside language providers, each opening its page under Agents", async () => {
  const agent = (id: AgentRuntimeStatus["id"], name: string, change: Partial<AgentRuntimeStatus> = {}): AgentRuntimeStatus => ({
    id, name, enabled: true, autoContinue: true, installed: true, version: "1.0.0",
    auth: { status: "signed-in", billing: "subscription" }, permissionMode: "default", diagnostics: [], ...change,
  });
  api.providers.mockResolvedValue([{ ...provider("tripo"), configured: false, status: "not_configured" }]);
  api.agents.mockResolvedValue([
    agent("claude-code-cli", "Claude Code"),
    agent("codex-cli", "Codex", { auth: { status: "signed-out", billing: "subscription" } }),
    agent("opencode-cli", "OpenCode", { installed: false, version: undefined }),
  ]);
  const openAgents = vi.fn();
  await act(async () => root.render(<ModelsSettings view={{ page: "providers" }} onViewChange={() => {}} onOpenAgents={openAgents} />));
  const group = () => container.querySelector('[aria-label="Agents"]');
  const names = () => [...group()?.querySelectorAll(".settings-provider-name") ?? []].map((name) => name.textContent);
  const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const pick = (label: string) => act(async () => tabs().find((tab) => tab.textContent === label)!.click());
  await vi.waitFor(() => expect(names()).toEqual(["Claude Code", "Codex", "OpenCode"]));

  // Only a signed-in agent counts as added; agents answer in language only.
  await pick("Added 1");
  expect(names()).toEqual(["Claude Code"]);
  await pick("Language");
  expect(names()).toHaveLength(3);
  await pick("3D");
  expect(group()).toBeNull();
  expect(container.textContent).toContain("tripo");

  await pick("All");
  const search = container.querySelector<HTMLInputElement>('[aria-label="All providers"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "claude");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(names()).toEqual(["Claude Code"]);
  expect(container.textContent).not.toContain("No providers match these filters");

  await act(async () => group()!.querySelector<HTMLButtonElement>('button[aria-label="Manage Claude Code"]')!.click());
  expect(openAgents).toHaveBeenCalledWith("claude-code-cli");

  // An installed agent has a provider's switch; one not installed points to its guide.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const row = (name: string) => [...group()!.querySelectorAll(".settings-row")].find((item) => item.textContent?.includes(name))!;
  expect(row("OpenCode").querySelector('[role="switch"]')).toBeNull();
  await act(async () => row("OpenCode").querySelector<HTMLButtonElement>('button[aria-label="Set up OpenCode"]')!.click());
  expect(openAgents).toHaveBeenCalledWith("opencode-cli");
  api.updateAgent.mockResolvedValue(agent("claude-code-cli", "Claude Code", { enabled: false }));
  await act(async () => row("Claude Code").querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  expect(api.updateAgent).toHaveBeenCalledWith("claude-code-cli", { enabled: false });
  expect(api.notify).toHaveBeenCalled();
  expect(row("Claude Code").querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
  expect(tabs().map((tab) => tab.textContent)).not.toContain("Added 1");
});
