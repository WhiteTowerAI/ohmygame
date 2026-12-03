// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProviderSummary } from "../src/shared/contracts.js";
import { CODEX_IMAGE_MODEL } from "../src/daemon/agent-runtimes/codex-image-provider.js";

const provider: ProviderSummary = {
  id: "codex-cli",
  name: "Codex CLI",
  configured: true,
  authStatus: "signed-in",
  enabled: true,
  status: "connected",
  capabilities: ["image"],
  methods: [],
};
const api = {
  listImageModelCatalog: vi.fn(async () => ({
    models: [CODEX_IMAGE_MODEL],
    providers: [],
  })),
  listVideoModelCatalog: vi.fn(async () => ({ models: [], providers: [] })),
  listModel3DCatalog: vi.fn(async () => ({ models: [], providers: [] })),
  listAudioModelCatalog: vi.fn(async () => ({ models: [], providers: [] })),
  listMediaGenerationOff: vi.fn(async () => []),
  recheckCodexImages: vi.fn(async (): Promise<ProviderSummary> => ({
    ...provider,
    configured: false,
    authStatus: "signed-out",
    status: "not_configured",
    error: "Sign in to Codex CLI",
  })),
  setProviderEnabled: vi.fn(async (_id: string, enabled: boolean) => ({
    ...provider,
    enabled,
  })),
  notifyAgentModelsChanged: vi.fn(),
  loginAgentRuntime: vi.fn(async () => ({ command: "codex login" })),
};
vi.doMock(path.resolve("src/renderer/api.ts"), async () => ({
  ...(await vi.importActual(path.resolve("src/renderer/api.ts"))),
  ...api,
}));
const { ModelsSettings } = await import("../src/renderer/models-settings.js");
const { GlobalMediaModelDefaults, ProjectMediaModelSettings } = await import("../src/renderer/media-model-defaults.js");
const { useLeaveGuard } = await import("../src/renderer/app-navigation.js");
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement | undefined;
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

it("offers an independent image switch and recheck without an API key form", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const openAgents = vi.fn();
  await act(async () =>
    root!.render(
      <ModelsSettings
        view={{ page: "provider", provider }}
        onViewChange={() => {}}
        onOpenAgents={openAgents}
      />,
    ),
  );
  expect(host.textContent).toContain("Codex Image");
  expect(host.textContent).not.toContain("Uses your saved Codex login");
  expect(host.querySelector('[aria-label="Global generation defaults"]')).toBeNull();
  expect(
    [...host.querySelectorAll("button")].some(
      (button) => button.textContent === "Sign in",
    ),
  ).toBe(false);
  expect(host.querySelector('input[type="password"]')).toBeNull();
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
  await act(async () => toggle.click());
  expect(api.setProviderEnabled).toHaveBeenCalledWith("codex-cli", false);
  const refresh = [...host.querySelectorAll("button")].find((button) =>
    /Check again|重新检测/.test(button.textContent ?? ""),
  )!;
  await act(async () => refresh.click());
  expect(api.recheckCodexImages).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("Sign in to Codex CLI");
  expect(
    host.querySelector('[role="switch"]')!.getAttribute("aria-checked"),
  ).toBe("false");
  expect(openAgents).not.toHaveBeenCalled();
});

it.each([
  { authStatus: "signed-in" as const, offersSignIn: false },
  { authStatus: "unknown" as const, offersSignIn: false },
  { authStatus: "signed-out" as const, offersSignIn: true },
])(
  "offers sign-in only for a signed-out CLI ($authStatus)",
  async ({ authStatus, offersSignIn }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(
        <ModelsSettings
          view={{
            page: "provider",
            provider: {
              ...provider,
              configured: authStatus === "signed-in",
              status:
                authStatus === "signed-in" ? "connected" : "not_configured",
              authStatus,
            },
          }}
          onViewChange={() => {}}
          onOpenAgents={() => {}}
        />,
      ),
    );
    const signIn = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Sign in",
    );
    expect(Boolean(signIn)).toBe(offersSignIn);
    if (!signIn) return;
    await act(async () => signIn.click());
    expect(api.loginAgentRuntime).toHaveBeenCalledExactlyOnceWith("codex-cli");
    expect(host.textContent).toContain("codex login");
    api.recheckCodexImages.mockResolvedValueOnce(provider);
    const refresh = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Check again",
    )!;
    await act(async () => refresh.click());
    expect(
      [...host.querySelectorAll("button")].some(
        (button) => button.textContent === "Sign in",
      ),
    ).toBe(false);
    expect(host.textContent).not.toContain("codex login");
  },
);

it("keeps the image switch available before a disabled provider has been checked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <ModelsSettings
        view={{
          page: "provider",
          provider: {
            ...provider,
            configured: false,
            authStatus: "unknown",
            enabled: false,
            status: "not_configured",
          },
        }}
        onViewChange={() => {}}
        onOpenAgents={() => {}}
      />,
    ),
  );
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle.click());
  expect(api.setProviderEnabled).toHaveBeenLastCalledWith("codex-cli", true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

it("keeps global media defaults hidden while empty and saves before connecting a missing project kind", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  let resolveImages!: (value: { models: never[]; providers: never[] }) => void;
  api.listImageModelCatalog.mockImplementationOnce(
    () => new Promise((resolve) => { resolveImages = resolve; }),
  );
  await act(async () => root!.render(<GlobalMediaModelDefaults />));
  // No loading card flashes before any media kind is known to have models.
  expect(host.querySelector('[aria-label="Global generation defaults"]')).toBeNull();
  await act(async () => resolveImages({ models: [], providers: [] }));
  expect(host.querySelector('[aria-label="Global generation defaults"]')).toBeNull();

  let resolveSave!: () => void;
  const save = vi.fn(() => new Promise<void>((resolve) => { resolveSave = resolve; }));
  function GuardedProjectDefaults() {
    useLeaveGuard(save, () => {});
    return (
      <ProjectMediaModelSettings
        project={{ id: "p1", name: "Game", type: "asset-canvas", updatedAt: "", workspacePath: "/tmp/p1", preview: { status: "waiting" } }}
        onSaved={() => {}}
      />
    );
  }
  window.location.hash = "#/projects/p1";
  await act(async () => root!.render(<GuardedProjectDefaults />));
  await act(async () => host!.querySelector<HTMLButtonElement>('button[aria-label="Default models"]')!.click());
  const connectSpeech = document.body.querySelector<HTMLButtonElement>('button[aria-label="Connect a provider for Speech"]')!;
  expect(connectSpeech).not.toBeNull();
  await act(async () => connectSpeech.click());
  expect(save).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe("#/projects/p1");
  await act(async () => resolveSave());
  expect(window.location.hash).toBe("#/settings/providers?kind=audio");
  window.location.hash = "";
});
