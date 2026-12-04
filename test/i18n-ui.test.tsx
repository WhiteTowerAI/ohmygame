// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentModel } from "../src/shared/contracts.js";

// The saved preference is read once, when the i18n module loads.
localStorage.setItem("ohmygame:language", "zh-CN");
vi.doMock(path.resolve("src/renderer/api.ts"), async () => ({
  ...(await vi.importActual(path.resolve("src/renderer/api.ts"))),
  getResponsesTransport: vi.fn(async () => ({ mode: "auto" })),
  updateResponsesTransport: vi.fn(),
  listProviders: vi.fn(async () => [
    {
      id: "deepseek",
      name: "DeepSeek",
      configured: true,
      capabilities: ["language"],
      status: "connected",
      methods: [],
    },
  ]),
  listAgentRuntimes: vi.fn(async () => []),
  listModels: vi.fn(async () => ({
    models: [],
    defaultReasoningLevel: "medium",
  })),
}));
const { language, t, tNodes } = await import("../src/renderer/i18n.js");
const { ProviderResponsesTransport } =
  await import("../src/renderer/responses-transport-settings.js");
const { CanvasTableAI, ExpandedCanvasTable } =
  await import("../src/renderer/canvas-table-node.js");
const { CanvasTableStorage } =
  await import("../src/renderer/canvas-table-storage.js");
const { createCanvasTable } = await import("../src/shared/canvas-table.js");
const { Onboarding } = await import("../src/renderer/onboarding.js");
const { ModelSelector } = await import("../src/renderer/model-selector.js");
const { conversationTitle } = await import("../src/renderer/conversation-menu.js");
const { canvasBoardLabel } = await import("../src/renderer/canvas-workspace.js");

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("renders the saved Simplified Chinese preference", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  expect(language).toBe("zh-CN");
  expect(document.documentElement.lang).toBe("zh-CN");
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(<ProviderResponsesTransport providerId="relay" />),
  );
  expect(host.querySelector(".settings-row-text strong")?.textContent).toBe("Responses 连接方式");
  expect(host.querySelector(".ui-select")?.textContent).toBe("自动");
});

it("fills message placeholders with text or React nodes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  expect(t("planStatus.completed", { completed: 2, total: 5 })).toBe(
    "已完成 2 / 5 步",
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <p>
        {tNodes("sendToProject.added", {
          project: <strong>Demo</strong>,
          path: <code>assets/a.png</code>,
        })}
      </p>,
    ),
  );
  expect(host.innerHTML).toBe(
    "<p>已添加到 <strong>Demo</strong>：<code>assets/a.png</code></p>",
  );
});

it("shows table adoption and CSV replacement warnings in Chinese", () => {
  const table = createCanvasTable("Equipment", "items");
  const storage = new CanvasTableStorage("project");
  storage.changeGeneration(table.id, { proposal: table });
  const tables = { storage, open: vi.fn(), add: vi.fn() };
  const candidate = renderToStaticMarkup(
    <CanvasTableAI
      table={table}
      tables={tables}
      textModels={{ models: [], modelStatus: "ready" }}
    />,
  );
  expect(candidate).toContain("候选草稿——请检查后再替换表格。");
  expect(candidate).not.toContain("Candidate draft");
  const editor = renderToStaticMarkup(
    <ExpandedCanvasTable table={table} tables={tables} initialMode="edit" />,
  );
  expect(editor).toContain("导入 CSV 会替换表格，可通过撤销恢复。");
  expect(editor).not.toContain("Paste cells from a spreadsheet");
});

it("translates both onboarding steps and preserves provider names", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const props = { onStepChange: vi.fn(), onFinish: vi.fn() };
  await act(async () => root!.render(<Onboarding step="welcome" {...props} />));
  expect(host.querySelector("h1")?.textContent).toBe("欢迎使用 OhMyGame");
  expect(
    host.querySelector('[role="radiogroup"][aria-label="主题"]')?.textContent,
  ).toBe("跟随系统浅色深色");
  expect(
    host.querySelector('[role="radiogroup"][aria-label="配色"]')?.textContent,
  ).toBe("中性暖调高对比");
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="摸摸像素小狗"]')!.click(),
  );
  expect(host.querySelector(".onboarding-pup-bubble")?.textContent).toBe("汪!");
  expect(host.querySelector("footer")?.textContent).toBe("继续");
  await act(async () => root!.render(<Onboarding step="connect" {...props} />));
  expect(host.querySelector("h1")?.textContent).toBe("连接 AI");
  expect(
    host.querySelector(".onboarding-picker .onboarding-section-title")
      ?.textContent,
  ).toBe("模型服务商");
  expect(
    host.querySelector('[role="group"][aria-label="DeepSeek"] .onboarding-row-title')
      ?.textContent,
  ).toBe("DeepSeek");
  expect(
    host.querySelector('[role="group"][aria-label="Ollama"]')?.textContent,
  ).toContain("本地");
  expect(host.querySelector("footer")?.textContent).toBe("先逛逛，稍后配置");
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="添加自定义服务商"]')!
      .click(),
  );
  expect(host.querySelector("h1")?.textContent).toBe("添加自定义服务商");
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(
    host.querySelector('[aria-label="自定义服务商"]')?.textContent,
  ).toContain("显示名称");
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(
        ".onboarding-progress > button:nth-child(2)",
      )!
      .click(),
  );
  expect(
    host
      .querySelector('[role="group"][aria-label="DeepSeek"] .onboarding-icon-button')
      ?.getAttribute("aria-label"),
  ).toBe("已连接");
  expect(host.querySelectorAll(".onboarding-progress > button")).toHaveLength(
    2,
  );
});

it("localizes the model picker's thinking and recent models", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const model: AgentModel = { provider: "openai", providerName: "OpenAI", id: "test", name: "Test", reasoningLevels: ["medium", "high"] };
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<ModelSelector models={[model]} value={model} reasoningLevel="medium" onChange={() => {}} onReasoningChange={() => {}} />));
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(document.querySelector(".model-picker-thinking")?.textContent).toBe("思考中高");
  expect(document.querySelector('[role="radiogroup"]')?.getAttribute("aria-label")).toBe("思考");
  const all = document.querySelector<HTMLButtonElement>(".model-picker-more")!;
  expect(all.textContent).toBe("全部模型");
  await act(async () => all.click());
  expect(document.querySelector(".model-picker-back")?.getAttribute("aria-label")).toBe("返回");
});

it("shows the names the app gives new conversations and boards in Chinese, and leaves names people chose", () => {
  expect(conversationTitle("New conversation")).toBe("新对话");
  expect(conversationTitle("Boss rush")).toBe("Boss rush");
  expect(canvasBoardLabel("Main")).toBe("主画板");
  expect(canvasBoardLabel("Untitled")).toBe("未命名画板");
  expect(canvasBoardLabel("Level art")).toBe("Level art");
});

it("offers to connect a model when the composer has none to choose from", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<ModelSelector models={[]} onChange={() => {}} onReasoningChange={() => {}} />));
  const connect = host.querySelector<HTMLButtonElement>(".model-selector-connect")!;
  expect(connect.textContent).toBe("连接模型");
  expect(connect.disabled).toBe(false);
  await act(async () => connect.click());
  expect(window.location.hash).toBe("#/settings/providers");
  // While models load, or on the canvas, it stays the picker.
  await act(async () => root!.render(<ModelSelector models={[]} status="loading" onChange={() => {}} onReasoningChange={() => {}} />));
  expect(host.querySelector(".model-selector-connect")).toBeNull();
});
