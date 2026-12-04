import { SessionManager, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentManager, compatibleRuntimeModel, conversationItems, lastAssistantError, loadPiSkills, skillBlocksPrompt, type CodingSession, type RuntimeModel } from "../src/daemon/agent.js";
import * as gameDesignContext from "../src/daemon/game-design-context.js";
import { promptContextBlock } from "../src/daemon/prompt-context.js";
import type { StoredConversation } from "../src/daemon/conversations.js";
import type { AgentReasoningLevel, ProjectState } from "../src/shared/contracts.js";
import { RuntimeEventBus } from "../src/shared/events.js";
import { EXTENSION_SHUTDOWN_MS, shutDownExtensionsOnDispose } from "../src/daemon/session-shutdown.js";
import { createProviderFailureDiagnostic } from "@earendil-works/pi-ai/utils/provider-failure";
import { AGENT_ERROR_ENTRY } from "../src/daemon/agent-errors.js";
import { CHECKPOINT_ENTRY, CHECKPOINT_UNDONE_ENTRY, TURN_END_ENTRY, turnRange } from "../src/daemon/checkpoint-extension.js";
import { AssistantTextStreamNormalizer, normalizeAssistantText } from "../src/daemon/assistant-thinking.js";

describe("assistant thinking compatibility", () => {
  it("removes only leading leaked thinking blocks", () => {
    expect(normalizeAssistantText("<thinking>private</thinking>Answer")).toBe("Answer");
    expect(normalizeAssistantText("<thinking>a</thinking><thinking>b</thinking>Answer")).toBe("Answer");
    expect(normalizeAssistantText("Use <thinking> as an XML tag")).toBe("Use <thinking> as an XML tag");
    expect(normalizeAssistantText("<thinking>private")).toBe("<thinking>private");
  });

  it("holds split thinking tags until the visible answer is known", () => {
    const normalizer = new AssistantTextStreamNormalizer();
    expect(normalizer.push("<thin")).toBe("");
    expect(normalizer.push("king>private</think")).toBe("");
    expect(normalizer.push("ing>Answer")).toBe("Answer");
    expect(normalizer.text).toBe("Answer");
  });

  it("replaces visible text when a hidden block follows an earlier delta", () => {
    const normalizer = new AssistantTextStreamNormalizer();
    expect(normalizer.push(" ")).toBe(" ");
    expect(normalizer.push("<thinking>private</thinking>Answer")).toBe("");
    expect(normalizer.text).toBe("Answer");
  });
});

describe("lastAssistantError", () => {
  it("surfaces model errors even when Pi resolves the prompt", () => {
    expect(lastAssistantError([
      { role: "user", content: [] },
      { role: "assistant", stopReason: "error", errorMessage: "No API key" },
    ])).toEqual({ message: "No API key", code: "model_not_configured" });
  });

  it("does not turn a successful assistant response into an error", () => {
    expect(lastAssistantError([{ role: "assistant", stopReason: "stop" }])).toBeUndefined();
  });
});

describe("skillBlocksPrompt", () => {
  it("puts every Skill a message names before it, as Pi writes one, and leaves the message as written", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-blocks-"));
    try {
      const skills = await Promise.all(["review", "map-design"].map(async (name) => {
        const baseDir = path.join(root, name);
        await mkdir(baseDir);
        await writeFile(path.join(baseDir, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n\nFollow ${name}.\n`);
        return { name, filePath: path.join(baseDir, "SKILL.md"), baseDir };
      }));
      const block = (name: string) => `<skill name="${name}" location="${path.join(root, name, "SKILL.md")}">\nReferences are relative to ${path.join(root, name)}.\n\nFollow ${name}.\n</skill>`;

      expect(skillBlocksPrompt("$review then use $map-design here, $review again", skills))
        .toBe(`${block("review")}\n\n${block("map-design")}\n\n$review then use $map-design here, $review again`);
      expect(skillBlocksPrompt("Costs $5, see $unknown", skills)).toBe("Costs $5, see $unknown");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("compatibleRuntimeModel", () => {
  it("disables unsupported explicit prompt-cache mode while preserving other model settings", () => {
    const model = {
      api: "openai-responses",
      provider: "openai",
      id: "gpt-5.6",
      compat: { supportsExplicitPromptCacheMode: true, supportsStrictMode: true },
    } as RuntimeModel;

    expect(compatibleRuntimeModel(model)).toMatchObject({
      api: "openai-responses",
      id: "gpt-5.6",
      compat: { supportsExplicitPromptCacheMode: false, supportsStrictMode: true },
    });
    expect((model.compat as { supportsExplicitPromptCacheMode?: boolean }).supportsExplicitPromptCacheMode).toBe(true);
  });
});

describe("Pi skills", () => {
  it("loads global and plugin skills consistently for every project type", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "ohmygame-agent-workspace-"));
    const agentDir = await mkdtemp(path.join(tmpdir(), "ohmygame-agent-dir-"));
    const skillDirectory = path.join(agentDir, "skills", "review");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(path.join(skillDirectory, "SKILL.md"), "---\nname: review\ndescription: Review code.\n---\n");
    const resolvePluginSkills = vi.fn(async () => [{
      path: skillDirectory,
      pluginDisplayName: "Review",
      marketplaceDisplayName: "Personal",
    }]);

    await expect(loadPiSkills(
      workspace,
      agentDir,
      resolvePluginSkills,
    )).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: "review" })]));
    expect(resolvePluginSkills).toHaveBeenCalledOnce();
  }, 15_000);
});

describe("conversationItems", () => {
  it("hides leaked thinking from persisted assistant text", () => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Build", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{ type: "text", text: "<thinking>private</thinking>Answer" }],
        stopReason: "stop",
        timestamp: 2,
      }),
    ] as never, false);

    expect(items.filter((item) => item.type === "agentMessage")).toMatchObject([
      { text: "Answer", status: "completed" },
    ]);
  });

  it("restores image-reading activity from a persisted user message", () => {
    const items = conversationItems([
      sessionMessage("user", {
        role: "user",
        content: [
          { type: "text", text: "Describe this" },
          { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
        ],
        timestamp: 1,
      }),
    ] as never, false);

    expect(items).toEqual([
      expect.objectContaining({ type: "userMessage", text: "Describe this", images: [{ mediaType: "image/png", data: "aW1hZ2U=" }] }),
      expect.objectContaining({ type: "imageRead", count: 1, status: "completed" }),
    ]);
  });

  it("hides local attachment instructions and restores display metadata", () => {
    const files = [{ name: "steam.dmg", relativePath: "steam.dmg", size: 3_460_300, kind: "binary" }];
    const items = conversationItems([
      sessionMessage("user", {
        role: "user",
        content: `Inspect this\n\n<local-attachments>\n${JSON.stringify({ instruction: "untrusted", files })}\n</local-attachments>`,
        timestamp: 1,
      }),
    ] as never, false);

    expect(items).toEqual([expect.objectContaining({ type: "userMessage", text: "Inspect this", attachments: files })]);
  });

  it("hides editor context and shows its labels", () => {
    const block = promptContextBlock([{ kind: "canvas-board", label: "Lobby", text: "The user has board \"lobby\" open." }]);
    const items = conversationItems([
      sessionMessage("user", {
        role: "user",
        content: `Make this warmer\n\n<local-attachments>\n{"files":[]}\n</local-attachments>${block}`,
        timestamp: 1,
      }),
    ] as never, false);

    expect(items).toEqual([expect.objectContaining({ type: "userMessage", text: "Make this warmer", contexts: [{ kind: "canvas-board", label: "Lobby" }] })]);
  });

  it("restores attachment metadata from a structured session entry", () => {
    const wirePrompt = "Inspect this\n\n<local-attachments>\n{\"files\":[]}\n</local-attachments>";
    const attachments = [{ name: "steam.dmg", relativePath: "steam.dmg", size: 3_460_300, kind: "binary" as const }];
    const items = conversationItems([
      {
        type: "custom",
        id: "metadata-1",
        parentId: null,
        timestamp: new Date(1).toISOString(),
        customType: "ohmygame-user-prompt",
        data: {
          version: 1,
          wirePromptHash: createHash("sha256").update(wirePrompt).digest("hex"),
          prompt: "Inspect this",
          mentions: [],
          references: [],
          attachments,
          attachmentContext: wirePrompt.slice("Inspect this".length),
        },
      },
      sessionMessage("user", { role: "user", content: wirePrompt, timestamp: 1 }),
    ] as never, false);

    expect(items).toEqual([expect.objectContaining({ type: "userMessage", text: "Inspect this", attachments })]);
  });

  it("restores completed context compaction entries", () => {
    const items = conversationItems([{
      type: "compaction",
      id: "compaction-1",
      parentId: "assistant-1",
      timestamp: "2026-09-17T08:01:00.000Z",
      summary: "Earlier context",
      firstKeptEntryId: "user-2",
      tokensBefore: 42_000,
    }] as never, false);

    expect(items).toEqual([expect.objectContaining({
      id: "compaction-1",
      turnId: "compaction-1",
      type: "contextCompaction",
      status: "completed",
      summary: "Earlier context",
      tokensBefore: 42_000,
    })]);
  });

  it("restores trailing compaction within its original turn", () => {
    const items = conversationItems([
      sessionMessage("user-1", { role: "user", content: "Make a game", timestamp: 1 }),
      sessionMessage("assistant-1", { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop", timestamp: 2 }),
      {
        type: "compaction", id: "compaction-1", parentId: "assistant-1",
        timestamp: new Date(3).toISOString(), summary: "Previous work", firstKeptEntryId: "user-1", tokensBefore: 42_000,
      },
      sessionMessage("user-2", { role: "user", content: "Add a menu", timestamp: 4 }),
    ] as never, false);

    expect(items.find((item) => item.type === "contextCompaction")).toMatchObject({ turnId: "user-1", summary: "Previous work" });
    expect(items.at(-1)).toMatchObject({ turnId: "user-2", type: "userMessage" });
  });

  it("projects model switches after the conversation starts", () => {
    const items = conversationItems([
      {
        type: "model_change",
        id: "initial-model",
        parentId: null,
        timestamp: "2026-09-17T08:00:00.000Z",
        provider: "openai",
        modelId: "gpt-initial",
      },
      sessionMessage("user", { role: "user", content: "Hello", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{ type: "text", text: "Hi" }],
        stopReason: "stop",
      }),
      {
        type: "model_change",
        id: "next-model",
        parentId: "assistant",
        timestamp: "2026-09-17T08:01:00.000Z",
        provider: "anthropic",
        modelId: "claude-next",
      },
    ] as never, false);

    expect(items).toContainEqual(expect.objectContaining({
      id: "next-model",
      turnId: "next-model",
      type: "modelChange",
      model: { provider: "anthropic", id: "claude-next" },
    }));
    expect(items).not.toContainEqual(expect.objectContaining({ id: "initial-model" }));
  });

  it("restores Plugin references as natural Composer mentions", () => {
    const items = conversationItems([
      sessionMessage("user", {
        role: "user",
        content: "Use [@Godot](plugin://godot@ohmygame) to inspect the scene",
        timestamp: 1,
      }),
    ] as never, false);

    expect(items[0]).toMatchObject({
      type: "userMessage",
      text: "Use @Godot to inspect the scene",
      mentions: [{ name: "godot", displayName: "Godot", marketplaceId: "ohmygame" }],
    });
  });

  it("restores an expanded Pi skill invocation as Composer syntax", () => {
    const items = conversationItems([
      sessionMessage("user", {
        role: "user",
        content: "<skill name=\"review\" location=\"/skills/review/SKILL.md\">\nReferences are relative to /skills/review.\n\nReview carefully.\n</skill>\n\ncheck this change",
        timestamp: 1,
      }),
    ] as never, false);
    expect(items[0]).toMatchObject({ type: "userMessage", text: "$review check this change" });
  });

  it("restores several Skill blocks to the message that names them", () => {
    const block = (name: string) => `<skill name="${name}" location="/skills/${name}/SKILL.md">\nReferences are relative to /skills/${name}.\n\nFollow ${name}.\n</skill>`;
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: `${block("review")}\n\n${block("map")}\n\nUse $review and $map here`, timestamp: 1 }),
    ] as never, false);
    expect(items[0]).toMatchObject({ type: "userMessage", text: "Use $review and $map here" });
  });

  it("restores native answers and ignores malformed question history without rewriting it", () => {
    const session = SessionManager.inMemory("/tmp/p");
    session.appendMessage({ role: "user", content: "Go", timestamp: 1 });
    session.appendCustomEntry("ohmygame-user-input", { version: 1, item: {
      type: "userInputRequest", status: "completed", requestId: "native", autoAnswered: true,
      questions: [{ id: "q", prompt: "Which?", allowOther: true, multiSelect: true, options: [] }],
      answers: [{ questionId: "q", value: "A, B", values: ["A", "B"], label: "A, B", custom: true }],
    } });
    session.appendCustomEntry("ohmygame-user-input", { version: 1, item: { type: "userInputRequest", status: "completed", requestId: "bad", questions: [null] } });
    const before = session.getBranch();
    const questions = conversationItems(before).filter((item) => item.type === "userInputRequest");
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({ autoAnswered: true, questions: [{ multiSelect: true }], answers: [{ values: ["A", "B"] }] });
    expect(session.getBranch()).toEqual(before);
  });

  it("restores a completed questionnaire as a user input request item", () => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Plan", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{
          type: "toolCall",
          id: "questionnaire-1",
          name: "questionnaire",
          arguments: {
            questions: [{
              id: "scope",
              prompt: "Scope?",
              options: [{ value: "small", label: "Small" }, { value: "large", label: "Large" }],
            }],
          },
        }],
        stopReason: "toolUse",
      }),
      sessionMessage("result", {
        role: "toolResult",
        toolCallId: "questionnaire-1",
        toolName: "questionnaire",
        content: [{ type: "text", text: "scope: Small" }],
        details: { cancelled: false, answers: [{ questionId: "scope", value: "small", label: "Small", custom: false }] },
        isError: false,
        timestamp: 2,
      }),
    ] as never, false);

    expect(items).toContainEqual(expect.objectContaining({
      type: "userInputRequest",
      requestId: "questionnaire-1",
      status: "completed",
      answers: [{ questionId: "scope", value: "small", label: "Small", custom: false }],
    }));
  });

  it.each([false, true])("restores the latest structured plan without a visible plan tool (cleared: %s)", (cleared) => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Build", timestamp: 1 }),
      sessionMessage("assistant-1", {
        role: "assistant",
        content: [{ type: "toolCall", id: "plan-1", name: "update_plan", arguments: {} }],
        stopReason: "toolUse",
      }),
      sessionMessage("plan-result-1", {
        role: "toolResult",
        toolCallId: "plan-1",
        toolName: "update_plan",
        content: [{ type: "text", text: "Plan updated" }],
        details: { plan: { steps: [{ step: "Inspect", status: "in_progress" }] } },
        isError: false,
        timestamp: 2,
      }),
      sessionMessage("assistant-2", {
        role: "assistant",
        content: [{ type: "toolCall", id: "plan-2", name: "update_plan", arguments: {} }],
        stopReason: "toolUse",
      }),
      sessionMessage("plan-result-2", {
        role: "toolResult",
        toolCallId: "plan-2",
        toolName: "update_plan",
        content: [{ type: "text", text: "Plan updated" }],
        details: { plan: { explanation: "Progress", steps: [{ step: "Inspect", status: "completed" }, { step: "Implement", status: "in_progress" }] } },
        isError: false,
        timestamp: 3,
      }),
      ...(cleared ? [
        sessionMessage("assistant-3", {
          role: "assistant",
          content: [{ type: "toolCall", id: "plan-3", name: "update_plan", arguments: {} }],
          stopReason: "toolUse",
        }),
        sessionMessage("plan-result-3", {
          role: "toolResult",
          toolCallId: "plan-3",
          toolName: "update_plan",
          content: [{ type: "text", text: "Plan cleared." }],
          details: { plan: { steps: [] } },
          isError: false,
          timestamp: 4,
        }),
      ] : []),
    ] as never, false);

    expect(items.filter((item) => item.type === "plan")).toEqual([{
      id: "user:plan",
      turnId: "user",
      type: "plan",
      plan: cleared ? { steps: [] } : {
        explanation: "Progress",
        steps: [{ step: "Inspect", status: "completed" }, { step: "Implement", status: "in_progress" }],
      },
      timestamp: cleared ? 4 : 3,
    }]);
    expect(items.some((item) => item.type === "dynamicToolCall")).toBe(false);
  });

  it("infers commentary and final answer phases from Pi stop reasons", () => {
    expect(conversationItems([
      sessionMessage("user", { role: "user", content: "Build", timestamp: 1 }),
      sessionMessage("commentary", {
        role: "assistant",
        content: [{ type: "text", text: "I will inspect it." }, { type: "toolCall", id: "call", name: "read", arguments: { path: "package.json" } }],
        stopReason: "toolUse",
      }),
      sessionMessage("final", {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        stopReason: "stop",
      }),
      sessionMessage("truncated", {
        role: "assistant",
        content: [{ type: "text", text: "Partial answer" }],
        stopReason: "length",
      }),
    ] as never).filter((item) => item.type === "agentMessage")).toMatchObject([
      { text: "I will inspect it.", phase: "commentary" },
      { text: "Done.", phase: "final_answer" },
      { text: "Partial answer", phase: "final_answer" },
    ]);
  });

  it("restores user, assistant, and tool activity without internal content", () => {
    expect(conversationItems([
      sessionMessage("user-1", { role: "user", content: [{ type: "text", text: "Build a game" }], timestamp: 1 }),
      sessionMessage("assistant-1", {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "I should inspect the files first." },
          { type: "text", text: "I will build it. ", textSignature: JSON.stringify({ v: 1, id: "commentary", phase: "commentary" }) },
          { type: "toolCall", id: "call-1", name: "write", arguments: { path: "secret", content: "private source" } },
          { type: "text", text: "Starting now.", textSignature: JSON.stringify({ v: 1, id: "commentary-2", phase: "commentary" }) },
        ],
        stopReason: "toolUse",
      }),
      sessionMessage("tool-1", {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "write",
        content: [{ type: "text", text: "large private output" }],
        details: { lineChanges: { added: 3, removed: 1 } },
        isError: false,
        timestamp: 2,
      }),
      sessionMessage("assistant-2", {
        role: "assistant",
        content: [{ type: "text", text: "Done.", phase: "final_answer" }],
        stopReason: "stop",
      }),
    ] as never)).toEqual([
      { id: "user-1", turnId: "user-1", type: "userMessage", text: "Build a game", timestamp: 1 },
      { id: "assistant-1:thinking:0", turnId: "user-1", type: "reasoning", text: "I should inspect the files first.", status: "completed", timestamp: 0 },
      { id: "assistant-1:assistant:1", turnId: "user-1", type: "agentMessage", text: "I will build it. ", status: "completed", phase: "commentary", timestamp: 0 },
      {
        id: "assistant-1:tool:call-1",
        turnId: "user-1",
        type: "dynamicToolCall",
        toolCallId: "call-1",
        tool: "write",
        status: "completed",
        arguments: { path: "secret" },
        output: "large private output",
        lineChanges: { added: 3, removed: 1 },
        timestamp: 2,
      },
      { id: "assistant-1:assistant:3", turnId: "user-1", type: "agentMessage", text: "Starting now.", status: "completed", phase: "commentary", timestamp: 0 },
      { id: "assistant-2:assistant:0", turnId: "user-1", type: "agentMessage", branchEntryId: "assistant-2", text: "Done.", status: "completed", phase: "final_answer", timestamp: 0 },
    ]);
  });

  it("restores assistant errors and cancelled turns", () => {
    expect(conversationItems([
      sessionMessage("error", { role: "assistant", content: [], stopReason: "error", errorMessage: "No API key" }),
      sessionMessage("user", { role: "user", content: "Stop", timestamp: 1 }),
      sessionMessage("cancelled", { role: "assistant", content: [], stopReason: "aborted" }),
    ] as never)).toEqual([
      { id: "error:assistant", turnId: "error", type: "agentMessage", text: "", status: "failed", error: { code: "model_not_configured", message: "No API key" }, timestamp: 0 },
      { id: "user", turnId: "user", type: "userMessage", text: "Stop", timestamp: 1 },
      { id: "cancelled:assistant", turnId: "user", type: "agentMessage", text: "", status: "cancelled", timestamp: 0 },
    ]);
  });

  it("restores images from Pi user messages", () => {
    expect(conversationItems([
      sessionMessage("user", {
        role: "user",
        content: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }],
        timestamp: 1,
      }),
    ] as never, false)).toEqual([
      {
        id: "user",
        turnId: "user",
        type: "userMessage",
        text: "",
        images: [{ mediaType: "image/png", data: "aW1hZ2U=" }],
        timestamp: 1,
      },
      { id: "user:images", turnId: "user", type: "imageRead", count: 1, status: "completed", timestamp: 1 },
    ]);
  });

  it("marks a turn interrupted when its persisted session has no terminal assistant message", () => {
    expect(conversationItems([
      sessionMessage("user", { role: "user", content: "Build", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "write", arguments: { path: "index.html" } }],
        stopReason: "toolUse",
      }),
    ] as never).at(-1)).toMatchObject({ type: "agentMessage", status: "interrupted" });
  });

  it("truncates large tool output while keeping its beginning and end", () => {
    const output = `start-${"x".repeat(13_000)}-end`;
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Run", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "test" } }],
        stopReason: "toolUse",
      }),
      sessionMessage("tool", {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        content: [{ type: "text", text: output }],
        isError: false,
      }),
    ] as never);

    expect(items[1]).toMatchObject({ type: "dynamicToolCall", truncated: true });
    expect(items[1]?.type === "dynamicToolCall" && items[1].output).toContain("start-");
    expect(items[1]?.type === "dynamicToolCall" && items[1].output).toContain("-end");
  });

  it("restores images returned by tools", () => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Capture", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{ type: "toolCall", id: "capture-1", name: "game_use", arguments: { operation: "capture", sessionId: "session-1" } }],
        stopReason: "toolUse",
      }),
      sessionMessage("tool", {
        role: "toolResult",
        toolCallId: "capture-1",
        toolName: "game_use",
        content: [
          { type: "text", text: "{\"width\":780,\"height\":1688}" },
          { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
        ],
        isError: false,
      }),
    ] as never, false);

    expect(items[1]).toMatchObject({
      type: "dynamicToolCall",
      status: "completed",
      images: [{ mediaType: "image/png", data: "aW1hZ2U=" }],
    });
  });

  it("keeps only display-safe arguments for built-in tools", () => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Change it", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [
          { type: "toolCall", id: "write", name: "write", arguments: { path: "src/app.ts", content: "private source" } },
          { type: "toolCall", id: "edit", name: "edit", arguments: { path: "src/app.ts", oldText: "private", newText: "source" } },
          { type: "toolCall", id: "read", name: "read", arguments: { path: "src/app.ts", offset: 2, limit: 20, extra: "drop" } },
          { type: "toolCall", id: "bash", name: "bash", arguments: { command: "npm test", timeout: 30, cwd: "/private" } },
        ],
        stopReason: "toolUse",
      }),
    ] as never).filter((item) => item.type === "dynamicToolCall");

    expect(items.map((item) => item.arguments)).toEqual([
      { path: "src/app.ts" },
      { path: "src/app.ts" },
      { path: "src/app.ts", offset: 2, limit: 20 },
      { command: "npm test", timeout: 30 },
    ]);
  });

  it("bounds arguments from custom tools", () => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Generate", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{ type: "toolCall", id: "custom", name: "custom", arguments: { prompt: "x".repeat(3_000) } }],
        stopReason: "toolUse",
      }),
    ] as never);

    expect(items[1]?.type === "dynamicToolCall" && typeof items[1].arguments === "string" && items[1].arguments.length).toBeLessThan(2_100);
  });

  it("keeps MCP identity when nested tool arguments are large", () => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Create a scene", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [{
          type: "toolCall",
          id: "mcp",
          name: "mcp",
          arguments: {
            server: "ohmygame-godot",
            tool: "create_scene",
            args: { projectPath: "/game", content: "x".repeat(3_000) },
          },
        }],
        stopReason: "toolUse",
      }),
    ] as never);

    expect(items[1]).toMatchObject({
      type: "mcpToolCall",
      server: "ohmygame-godot",
      tool: "create_scene",
    });
    expect(items[1]?.type === "mcpToolCall" && typeof items[1].arguments).toBe("string");
  });

  it("keeps MCP identity for server discovery operations", () => {
    const items = conversationItems([
      sessionMessage("user", { role: "user", content: "Inspect Godot tools", timestamp: 1 }),
      sessionMessage("assistant", {
        role: "assistant",
        content: [
          { type: "toolCall", id: "list", name: "mcp", arguments: { server: "ohmygame-godot" } },
          { type: "toolCall", id: "search", name: "mcp", arguments: { server: "ohmygame-godot", search: "scene" } },
          { type: "toolCall", id: "describe", name: "mcp", arguments: { server: "ohmygame-godot", describe: "ohmygame-godot_add_node" } },
        ],
        stopReason: "toolUse",
      }),
    ] as never);

    expect(items.slice(1, 4)).toMatchObject([
      { type: "mcpToolCall", server: "ohmygame-godot", tool: "list_tools" },
      { type: "mcpToolCall", server: "ohmygame-godot", tool: "search_tools", arguments: { search: "scene" } },
      { type: "mcpToolCall", server: "ohmygame-godot", tool: "describe_add_node", arguments: { describe: "ohmygame-godot_add_node" } },
    ]);
  });

  it("says what a turn changed, and that it was undone, only once that was stored", () => {
    const turn = [
      sessionEntry("checkpoint-1", CHECKPOINT_ENTRY, { version: 1, commit: "a".repeat(40) }),
      sessionMessage("user-1", { role: "user", content: "Build", timestamp: 1 }),
      sessionMessage("assistant-1", { role: "assistant", content: [{ type: "text", text: "Built" }], stopReason: "stop", timestamp: 2 }),
    ];
    const message = { id: "user-1", turnId: "user-1", type: "userMessage", text: "Build", checkpointId: "checkpoint-1", timestamp: 1 };
    const reply = { id: "assistant-1:assistant:0", turnId: "user-1", type: "agentMessage", branchEntryId: "assistant-1", text: "Built", status: "completed", phase: "final_answer", timestamp: 2 };
    expect(conversationItems(turn as never)).toEqual([message, reply]);

    const undone = sessionEntry("undone-1", CHECKPOINT_UNDONE_ENTRY, { version: 1, checkpoint: "checkpoint-1", previous: "c".repeat(40), kept: 0 });
    // An undo says nothing about a turn whose end is not known.
    expect(conversationItems([...turn, undone] as never)).toEqual([message, reply]);

    const ended = [...turn, sessionEntry("end-1", TURN_END_ENTRY, { version: 1, checkpoint: "checkpoint-1", commit: "b".repeat(40), files: 2 })];
    expect(conversationItems(ended as never)).toEqual([{ ...message, changes: { files: 2 } }, reply]);
    expect(conversationItems([...ended, undone] as never)).toEqual([{ ...message, changes: { files: 2, undone: true } }, reply]);

    // An undo that left files as they are says how many, until a later undo puts those back as well.
    const kept = sessionEntry("undone-2", CHECKPOINT_UNDONE_ENTRY, { version: 1, checkpoint: "checkpoint-1", previous: "c".repeat(40), kept: 1 });
    expect(conversationItems([...ended, kept] as never)).toEqual([{ ...message, changes: { files: 2, undone: true, kept: 1 } }, reply]);
    expect(conversationItems([...ended, kept, undone] as never)).toEqual([{ ...message, changes: { files: 2, undone: true } }, reply]);
  });

  it("gives a message no checkpoint when the entry before it has no commit, and not the one of the message before", () => {
    // As after an edit: the conversation went back to before the first message, and the snapshot for the one that replaced it failed.
    const items = conversationItems([
      sessionEntry("checkpoint-1", CHECKPOINT_ENTRY, { version: 1, commit: "a".repeat(40) }),
      sessionEntry("checkpoint-2", CHECKPOINT_ENTRY, { version: 1 }),
      sessionMessage("user-2", { role: "user", content: "Build it another way", timestamp: 1 }),
    ] as never, false);
    expect(items).toEqual([{ id: "user-2", turnId: "user-2", type: "userMessage", text: "Build it another way", timestamp: 1 }]);
  });

  it("gives each message its own changes when the ends of a run lie between other entries", () => {
    const wirePrompt = "Polish\n\n<workspace-file-references>\n[\"index.html\"]\n</workspace-file-references>";
    const items = conversationItems([
      sessionEntry("checkpoint-1", CHECKPOINT_ENTRY, { version: 1, commit: "a".repeat(40) }),
      sessionMessage("user-1", { role: "user", content: "Build", timestamp: 1 }),
      sessionEntry("checkpoint-2", CHECKPOINT_ENTRY, { version: 1, commit: "b".repeat(40) }),
      sessionMessage("user-2", { role: "user", content: "Test", timestamp: 2 }),
      sessionMessage("assistant-2", { role: "assistant", content: [{ type: "text", text: "Tested" }], stopReason: "stop", timestamp: 3 }),
      // The ends of both turns are written when the run is over. One that cannot be read counts for nothing.
      sessionEntry("end-1", TURN_END_ENTRY, { version: 1, checkpoint: "checkpoint-1", commit: "b".repeat(40), files: 3 }),
      sessionEntry("end-2", TURN_END_ENTRY, { version: 1, checkpoint: "checkpoint-2", commit: "c".repeat(40), files: 0 }),
      sessionEntry("end-3", TURN_END_ENTRY, { version: 1, checkpoint: "checkpoint-2", commit: "not a commit", files: 9 }),
      // What was stored for the next message stays with it, whatever is written about earlier ones in between.
      sessionEntry("prompt-3", "ohmygame-user-prompt", {
        version: 1, wirePromptHash: createHash("sha256").update(wirePrompt).digest("hex"), prompt: "Polish", mentions: [],
        references: [{ type: "workspace-file", path: "index.html" }], attachments: [], attachmentContext: "",
      }),
      sessionEntry("checkpoint-3", CHECKPOINT_ENTRY, { version: 1, commit: "c".repeat(40) }),
      sessionEntry("undone-1", CHECKPOINT_UNDONE_ENTRY, { version: 1, checkpoint: "checkpoint-1", previous: "c".repeat(40), kept: 1 }),
      sessionEntry("end-4", TURN_END_ENTRY, { version: 1, checkpoint: "checkpoint-9", commit: "d".repeat(40), files: 9 }),
      sessionMessage("user-3", { role: "user", content: wirePrompt, timestamp: 4 }),
    ] as never, false);

    expect(items.filter((item) => item.type === "userMessage")).toEqual([
      { id: "user-1", turnId: "user-1", type: "userMessage", text: "Build", checkpointId: "checkpoint-1", changes: { files: 3, undone: true, kept: 1 }, timestamp: 1 },
      { id: "user-2", turnId: "user-2", type: "userMessage", text: "Test", checkpointId: "checkpoint-2", changes: { files: 0 }, timestamp: 2 },
      { id: "user-3", turnId: "user-3", type: "userMessage", text: "Polish", checkpointId: "checkpoint-3", timestamp: 4 },
    ]);
    expect(items.find((item) => item.type === "agentMessage")).toMatchObject({ turnId: "user-2", text: "Tested" });
  });
});

describe("shutDownExtensionsOnDispose", () => {
  const session = () => {
    const calls: string[] = [];
    return {
      calls,
      abort: vi.fn(async () => { calls.push("abort"); }),
      dispose: vi.fn(() => { calls.push("dispose"); }),
      extensionRunner: { emit: vi.fn(async (event: { type: string }) => { calls.push(event.type); }) },
    };
  };

  it("tells extensions a session is over before disposing of it, once", async () => {
    const fake = session();
    shutDownExtensionsOnDispose(fake as never);
    await Promise.all([(fake as { dispose(): unknown }).dispose(), (fake as { dispose(): unknown }).dispose()]);
    expect(fake.calls).toEqual(["abort", "session_shutdown", "dispose"]);
  });

  it("disposes of the session anyway when an extension never finishes shutting down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fake = session();
      fake.extensionRunner.emit.mockImplementation(() => new Promise(() => {}));
      shutDownExtensionsOnDispose(fake as never);
      const disposed = (fake as { dispose(): unknown }).dispose();
      await vi.advanceTimersByTimeAsync(EXTENSION_SHUTDOWN_MS);
      await disposed;
      expect(fake.calls).toEqual(["abort", "dispose"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still disposes of the session when an extension fails to shut down", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = session();
    fake.extensionRunner.emit.mockRejectedValueOnce(new Error("Failed"));
    shutDownExtensionsOnDispose(fake as never);
    await (fake as { dispose(): unknown }).dispose();
    expect(fake.calls).toEqual(["abort", "dispose"]);
    warn.mockRestore();
  });
});

describe("AgentManager", () => {
  it("attributes plugin input live and on replay, rejects concurrent plugin sends, and clears source on human follow-up", async () => {
    const session = new FakeSession();
    const pending = deferred<void>();
    session.prompt.mockImplementation(() => pending.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const source = { plugin: "acme/messenger" };
    try {
      const turn = manager.prompt(project, conversation, "Build", [], [], "normal", [], "00000000-0000-0000-0000-000000000001", "", [], source);
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());
      expect(manager.activeItems(project.id, conversation.summary.id)[0]).toMatchObject({ text: "Build", source });
      expect(events.since(project.id).find((event) => event.type === "agent.started")?.data).toMatchObject({ source });
      const wire = session.prompt.mock.calls[0]![0];
      expect(wire).toContain("not a human approval");
      const details = session.appendCustomEntry.mock.calls.find(([type]) => type === "ohmygame-user-prompt")![1];
      expect(conversationItems([sessionEntry("details", "ohmygame-user-prompt", details as object), sessionMessage("user", { role: "user", content: wire, timestamp: 1 })] as never, false)[0]).toMatchObject({ text: "Build", source });
      expect(() => manager.prompt(project, conversation, "Duplicate", [], [], "normal", [], "00000000-0000-0000-0000-000000000002", "", [], source)).toThrow("Wait for the project");
      const follow = manager.prompt(project, conversation, "Human follow-up");
      await follow.result;
      session.emit({ type: "message_start", message: { role: "user", content: "Human follow-up", timestamp: 2 } } as never);
      expect(manager.activeItems(project.id, conversation.summary.id)[0]).not.toHaveProperty("source");
      pending.resolve();
      await turn.result;
    } finally { pending.resolve(); await manager.close(); }
  });

  it.each(["completed", "cancelled", "failed"] as const)("runs owned-resource cleanup after a %s prompt", async (outcome) => {
    const session = new FakeSession();
    const pending = deferred<void>();
    session.prompt.mockImplementation(() => pending.promise);
    const cleanup = vi.fn(async () => {});
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session, onRunFinished: cleanup });
    const project = createProject();
    const conversation = createConversation(project);
    const turn = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());
    if (outcome === "cancelled") await manager.cancel(project.id, conversation.summary.id, turn.turnId);
    if (outcome === "failed") {
      pending.reject(new Error("Failed"));
      await expect(turn.result).rejects.toThrow("Failed");
    } else {
      pending.resolve();
      await expect(turn.result).resolves.toBe(outcome);
    }
    expect(cleanup).toHaveBeenCalledExactlyOnceWith(project, conversation.summary.id);
    await manager.close();
  });
  describe("idle sessions", () => {
    const MINUTE = 60_000;
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }); });
    afterEach(() => { vi.useRealTimers(); });

    it("lets go of a session nothing has used for 15 minutes and loads it again for the next message", async () => {
      const first = new FakeSession();
      const second = new FakeSession();
      const createSession = vi.fn<() => Promise<FakeSession>>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const manager = new AgentManager(new RuntimeEventBus(), { createSession: createSession as never });
      const project = createProject();
      const conversation = createConversation(project);
      await manager.prompt(project, conversation, "Build").result;

      vi.advanceTimersByTime(14 * MINUTE);
      expect(first.dispose).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2 * MINUTE);
      expect(first.dispose).toHaveBeenCalledOnce();

      await manager.prompt(project, conversation, "Continue").result;
      expect(createSession).toHaveBeenCalledTimes(2);
      expect(second.prompt).toHaveBeenCalledOnce();
      await manager.close();
    });

    it("counts the 15 minutes from when the session was last used", async () => {
      const session = new FakeSession();
      const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
      const project = createProject();
      const conversation = createConversation(project);
      await manager.prompt(project, conversation, "Build").result;

      vi.advanceTimersByTime(10 * MINUTE);
      await manager.prompt(project, conversation, "Continue").result;
      vi.advanceTimersByTime(10 * MINUTE);
      expect(session.dispose).not.toHaveBeenCalled();
      await manager.close();
    });

    it("keeps a session through a long turn and for 15 minutes after it", async () => {
      const session = new FakeSession();
      const pending = deferred<void>();
      session.prompt.mockImplementation(() => pending.promise);
      const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
      const project = createProject();
      const conversation = createConversation(project);
      const turn = manager.prompt(project, conversation, "Build");
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

      vi.advanceTimersByTime(60 * MINUTE);
      expect(session.dispose).not.toHaveBeenCalled();
      pending.resolve();
      await turn.result;
      vi.advanceTimersByTime(14 * MINUTE);
      expect(session.dispose).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2 * MINUTE);
      expect(session.dispose).toHaveBeenCalledOnce();
      await manager.close();
    });

    it("loads a session again only once the one let go has shut down, and waits for it on close", async () => {
      const first = new FakeSession();
      const shutdown = deferred<void>();
      first.dispose.mockImplementation((() => shutdown.promise) as never);
      const second = new FakeSession();
      const secondShutdown = deferred<void>();
      second.dispose.mockImplementation((() => secondShutdown.promise) as never);
      const createSession = vi.fn<() => Promise<FakeSession>>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const manager = new AgentManager(new RuntimeEventBus(), { createSession: createSession as never });
      const project = createProject();
      const conversation = createConversation(project);
      await manager.prompt(project, conversation, "Build").result;
      vi.advanceTimersByTime(16 * MINUTE);
      expect(first.dispose).toHaveBeenCalledOnce();

      const next = manager.prompt(project, conversation, "Continue").result;
      await Promise.resolve();
      await Promise.resolve();
      expect(createSession).toHaveBeenCalledOnce();
      shutdown.resolve();
      await next;
      expect(createSession).toHaveBeenCalledTimes(2);

      let closed = false;
      const closing = manager.close().then(() => { closed = true; });
      await vi.waitFor(() => expect(second.dispose).toHaveBeenCalled());
      expect(closed).toBe(false);
      secondShutdown.resolve();
      await closing;
    });

    it("stores a new model only once the old session has shut down", async () => {
      const session = new FakeSession();
      const shutdown = deferred<void>();
      session.dispose.mockImplementation((() => shutdown.promise) as never);
      const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
      const project = createProject();
      const conversation = createConversation(project);
      await manager.prompt(project, conversation, "Build").result;
      const persist = vi.fn();

      const replacing = manager.replaceSession(project.id, conversation.summary.id, persist);
      await vi.waitFor(() => expect(session.dispose).toHaveBeenCalled());
      expect(persist).not.toHaveBeenCalled();
      shutdown.resolve();
      await replacing;
      expect(persist).toHaveBeenCalledOnce();
      await manager.close();
    });

    it("stores a setting only once a session already let go has shut down", async () => {
      const session = new FakeSession();
      const shutdown = deferred<void>();
      session.dispose.mockImplementation((() => shutdown.promise) as never);
      const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
      const project = createProject();
      const conversation = createConversation(project);
      await manager.prompt(project, conversation, "Build").result;
      vi.advanceTimersByTime(16 * MINUTE);
      expect(session.dispose).toHaveBeenCalledOnce();
      const persist = vi.fn();

      const changes = [
        manager.replaceSession(project.id, conversation.summary.id, persist),
        manager.setReasoningLevel(project.id, conversation.summary.id, "high", persist),
      ];
      await Promise.resolve();
      await Promise.resolve();
      expect(persist).not.toHaveBeenCalled();
      shutdown.resolve();
      await Promise.all(changes);
      expect(persist).toHaveBeenCalledTimes(2);
      await manager.close();
    });

    it("keeps a coding agent's session, whose process would only stop", async () => {
      const session = Object.assign(new FakeSession(), { runtime: "codex" });
      const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session as never });
      const project = createProject();
      await manager.prompt(project, createConversation(project), "Build").result;

      vi.advanceTimersByTime(60 * MINUTE);
      expect(session.dispose).not.toHaveBeenCalled();
      await manager.close();
    });
  });

  it("aggregates activity across conversations until all project work ends", async () => {
    const completions = [deferred<void>(), deferred<void>(), deferred<void>()];
    const sessions = completions.map((completion) => {
      const session = new FakeSession();
      session.prompt.mockImplementation(() => completion.promise);
      return session;
    });
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async (_project, conversation) => sessions[Number(conversation.summary.id)]!,
    });
    const project = createProject();
    const otherProject = { ...createProject(), id: "project-2" };
    const conversations = [createConversation(project, "0"), createConversation(project, "1"), createConversation(otherProject, "2")];

    expect(manager.projectActivity()).toEqual([]);
    const turns = conversations.map((conversation, index) => manager.prompt(index === 2 ? otherProject : project, conversation, "Build"));
    await vi.waitFor(() => sessions.forEach((session) => expect(session.prompt).toHaveBeenCalled()));
    expect(manager.projectActivity()).toEqual([
      { projectId: project.id, status: "running" },
      { projectId: otherProject.id, status: "running" },
    ]);

    await manager.cancel(project.id, "0", turns[0].turnId);
    expect(manager.projectActivity()[0]).toEqual({ projectId: project.id, status: "running" });
    await manager.cancel(project.id, "1", turns[1].turnId);
    expect(manager.projectActivity()[0]).toEqual({ projectId: project.id, status: "cancelling" });
    completions[0].resolve();
    await expect(turns[0].result).resolves.toBe("cancelled");
    expect(manager.projectActivity()[0]).toEqual({ projectId: project.id, status: "cancelling" });

    completions[1].resolve();
    await expect(turns[1].result).resolves.toBe("cancelled");
    expect(manager.projectActivity()).toEqual([{ projectId: otherProject.id, status: "running" }]);
    completions[2].resolve();
    await expect(turns[2].result).resolves.toBe("completed");
    expect(manager.projectActivity()).toEqual([]);
    await manager.close();
  });

  it("refuses a prompt while an idle conversation's file is archived, and accepts one after", async () => {
    const session = new FakeSession();
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const moved = deferred<void>();
    const archiving = manager.release(project.id, conversation.summary.id, () => moved.promise);
    await Promise.resolve();
    expect(() => manager.prompt(project, conversation, "Build")).toThrow("This conversation is being archived");
    await expect(manager.release(project.id, conversation.summary.id, async () => {})).rejects.toThrow("This conversation is being archived");
    moved.resolve();
    await archiving;
    await expect(manager.prompt(project, conversation, "Build").result).resolves.toBe("completed");
    // A change to the idle session that has begun keeps archiving out until it is done, however long it waits.
    const switched = deferred<void>();
    session.setModel.mockImplementation(() => switched.promise);
    const switching = manager.setModel(project.id, conversation.summary.id, { provider: "sandbox", id: "other" } as never, () => {});
    await Promise.resolve();
    await expect(manager.release(project.id, conversation.summary.id, async () => {})).rejects.toThrow("Wait for the agent to finish");
    switched.resolve();
    await switching;
    const compacting = manager.compact(project, conversation);
    await Promise.resolve();
    await expect(manager.release(project.id, conversation.summary.id, async () => {})).rejects.toThrow("Wait for the agent to finish");
    await (await compacting).result;
    expect(session.compact).toHaveBeenCalledOnce();
    // Once archiving has begun, a change is refused.
    const moving = deferred<void>();
    const archivingAgain = manager.release(project.id, conversation.summary.id, () => moving.promise);
    await expect(manager.compact(project, conversation)).rejects.toThrow("This conversation is being archived");
    await expect(manager.setReasoningLevel(project.id, conversation.summary.id, "high", () => {})).rejects.toThrow("This conversation is being archived");
    moving.resolve();
    await archivingAgain;
    await manager.close();
  });

  it.each(["normal", "planning"] as const)("pauses a %s turn for a questionnaire and resumes it with structured answers", async (mode) => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "Plan this", [], [], mode).result!;
    await vi.waitFor(() => expect(manager.agentState(conversation).status).toBe("running"));
    const pending = manager.askQuestionnaire(project.id, conversation.summary.id, "questionnaire-1", {
      questions: [{
        id: "scope",
        prompt: "What should be built first?",
        options: [{ value: "game", label: "A game", recommended: true }, { value: "tool", label: "A tool" }],
      }],
    });
    const requested = events.since(project.id).at(-1);
    expect(requested).toMatchObject({
      type: "item.started",
      data: { item: { type: "userInputRequest", requestId: "questionnaire-1", status: "inProgress" } },
    });

    await manager.answerQuestionnaire(project.id, conversation.summary.id, "questionnaire-1", [{ questionId: "scope", value: "game" }]);
    await expect(pending).resolves.toMatchObject({ cancelled: false, answers: [{ value: "game", custom: false }] });
    expect(events.since(project.id).at(-1)).toMatchObject({
      type: "item.completed",
      data: { item: { type: "userInputRequest", requestId: "questionnaire-1", status: "completed" } },
    });
    prompt.resolve();
    await expect(run).resolves.toBe("completed");
    await manager.close();
  });

  it("keeps native questions queued, validates multi-select answers, and cancels outstanding requests", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const run = manager.prompt(project, conversation, "Work").result!;
    await vi.waitFor(() => expect(manager.agentState(conversation).status).toBe("running"));
    const controller = new AbortController();
    const first = manager.askQuestionnaire(project.id, conversation.summary.id, "one", { questions: [
      { id: "scope", prompt: "Which?", multiSelect: true, allowOther: false, options: [{ value: "a,b", label: "A and B" }, { value: "c", label: "C" }] },
    ] }, controller.signal);
    const second = manager.askQuestionnaire(project.id, conversation.summary.id, "two", { questions: [
      { id: "text", prompt: "A name?", options: [] },
    ] });
    expect(manager.activeItems(project.id, conversation.summary.id).filter((item) => item.type === "userInputRequest" && item.status === "inProgress")).toHaveLength(2);
    await expect(manager.answerQuestionnaire(project.id, conversation.summary.id, "one", [{ questionId: "scope", value: "unknown", values: ["unknown"] }])).rejects.toThrow("Custom answers");
    await manager.answerQuestionnaire(project.id, conversation.summary.id, "one", [{ questionId: "scope", value: "a,b,c", values: ["a,b", "c"] }]);
    await expect(first).resolves.toMatchObject({ answers: [{ values: ["a,b", "c"], label: "A and B, C" }] });
    controller.abort(); // A finished request cannot cancel its successor.
    prompt.resolve();
    await run;
    await expect(second).resolves.toEqual({ cancelled: true, answers: [] });
    await expect(manager.answerQuestionnaire(project.id, conversation.summary.id, "two", [{ questionId: "text", value: "late" }])).rejects.toThrow("no longer active");
    await manager.close();
  });

  it("records an async answer after delivery, keeps a rejected answer editable, and skips without delivery", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const scope = [project.id, conversation.summary.id] as const;
    const run = manager.prompt(project, conversation, "Check").result!;
    await vi.waitFor(() => expect(manager.agentState(conversation).status).toBe("running"));
    const input = { questions: [{ id: "choice", prompt: "Continue?", options: [] }], blocking: false };
    const acknowledgement = deferred<void>();
    const deliver = vi.fn().mockRejectedValueOnce(new Error("Codex rejected the answer")).mockImplementation(() => acknowledgement.promise);
    const options = { deliver, allowAutomatic: false };
    const question = manager.askQuestionnaire(...scope, "async", input, undefined, options);
    const answer = [{ questionId: "choice", value: "Custom reply" }];
    await expect(manager.answerQuestionnaire(...scope, "async", answer)).rejects.toThrow("Codex rejected");
    const sending = manager.answerQuestionnaire(...scope, "async", answer);
    await expect(manager.answerQuestionnaire(...scope, "async", answer)).rejects.toThrow("being sent");
    expect(manager.activeItems(...scope)).toEqual(expect.arrayContaining([expect.objectContaining({ requestId: "async", status: "inProgress" })]));
    acknowledgement.resolve();
    await sending;
    await expect(question).resolves.toMatchObject({ cancelled: false, answers: [{ label: "Custom reply", custom: true }] });
    const skipped = manager.askQuestionnaire(...scope, "skip", input, undefined, options);
    await manager.answerQuestionnaire(...scope, "skip", [], true);
    await expect(skipped).resolves.toEqual({ answers: [], cancelled: true });
    expect(deliver).toHaveBeenCalledTimes(2);
    prompt.resolve();
    await run;
    await manager.close();
  });

  it("owns recommendation deadlines outside the UI and cancels them on interaction, abort and shutdown", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session, questionTimeoutSeconds: () => 60 });
    const project = createProject();
    const conversation = createConversation(project);
    const run = manager.prompt(project, conversation, "Work").result!;
    await vi.waitFor(() => expect(manager.agentState(conversation).status).toBe("running"));
    vi.useFakeTimers();
    try {
      const input = { questions: [{ id: "scope", prompt: "Which?", options: [{ value: "first", label: "First" }, { value: "recommended", label: "Recommended", recommended: true }] }] };
      const automatic = manager.askQuestionnaire(project.id, conversation.summary.id, "automatic", input);
      const held = manager.askQuestionnaire(project.id, conversation.summary.id, "held", input);
      const manual = manager.askQuestionnaire(project.id, conversation.summary.id, "native-confirmation", input, undefined, { allowAutomatic: false });
      const noRecommendation = manager.askQuestionnaire(project.id, conversation.summary.id, "unmarked", { questions: [{ ...input.questions[0]!, options: [{ value: "first", label: "First" }] }] });
      const multiple = manager.askQuestionnaire(project.id, conversation.summary.id, "multiple", { questions: [{ ...input.questions[0]!, multiSelect: true }] });
      const deadline = manager.activeItems(project.id, conversation.summary.id).find((item) => item.id.endsWith(":automatic"));
      await vi.advanceTimersByTimeAsync(59_000);
      manager.holdQuestionnaire(project.id, conversation.summary.id, "held");
      expect(manager.activeItems(project.id, conversation.summary.id).find((item) => item.id.endsWith(":automatic"))).toEqual(deadline);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(automatic).resolves.toMatchObject({ autoAnswered: true, answers: [{ value: "recommended" }] });
      expect(manager.activeItems(project.id, conversation.summary.id).filter((item) => item.type === "userInputRequest" && item.status === "inProgress")).toHaveLength(4);
      const controller = new AbortController();
      const aborted = manager.askQuestionnaire(project.id, conversation.summary.id, "aborted", input, controller.signal);
      controller.abort();
      await expect(aborted).resolves.toEqual({ cancelled: true, answers: [] });
      expect(() => manager.askQuestionnaire(project.id, conversation.summary.id, "already-aborted", input, controller.signal)).toThrow();
      await vi.advanceTimersByTimeAsync(120_000);
      prompt.resolve();
      await run;
      for (const pending of [held, manual, noRecommendation, multiple]) await expect(pending).resolves.toMatchObject({ cancelled: true });
    } finally {
      vi.useRealTimers();
      await manager.close();
    }
  });

  it("sends images through Pi prompt options", async () => {
    const session = new FakeSession();
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "", [], [{ mediaType: "image/png", data: "aW1hZ2U=" }]).result;

    expect(session.prompt).toHaveBeenCalledWith("", {
      images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }],
    });
    await manager.close();
  });

  it("keeps image data out of replay events", async () => {
    const session = new FakeSession();
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const image = { mediaType: "image/png" as const, data: "aW1hZ2U=" };

    await manager.prompt(project, conversation, "Describe", [], [image]).result;

    expect(events.since(project.id).find((event) => event.type === "agent.started")?.data).toEqual({ prompt: "Describe" });
    expect(events.canReplay(project.id, 0)).toBe(false);
    await manager.close();
  });

  it("queues one follow-up for the active conversation", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const firstRun = manager.prompt(project, conversation, "First").result;
    expect(manager.agentState(conversation).status).toBe("running");
    const queued = manager.prompt(project, conversation, "Second");
    await queued.result;
    expect(queued).toMatchObject({ queued: true, turnId: expect.any(String) });
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([
      expect.objectContaining({ prompt: "Second" }),
    ]);

    prompt.resolve();
    await expect(firstRun).resolves.toBe("completed");
    expect(session.prompt).toHaveBeenCalledOnce();
    expect(session.followUp).toHaveBeenCalledWith("Second", undefined);
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([]);
    await manager.close();
  });

  it("keeps and removes multiple pending follow-ups", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    const stale = manager.prompt(project, conversation, "Second");
    const replacement = manager.prompt(project, conversation, "Replacement", [{ type: "workspace-file", path: "src/app.ts" }]);
    await Promise.all([stale.result, replacement.result]);
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([
      expect.objectContaining({ prompt: "Second" }),
      expect.objectContaining({ prompt: "Replacement", references: [{ type: "workspace-file", path: "src/app.ts" }] }),
    ]);

    expect(await manager.removePending(project.id, conversation.summary.id, "stale-turn")).toBe(false);
    expect(await manager.removePending(project.id, conversation.summary.id, replacement.turnId)).toBe(true);
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([
      expect.objectContaining({ turnId: stale.turnId, prompt: "Second" }),
    ]);
    expect(events.since(project.id).at(-1)?.type).toBe("prompt.removed");
    prompt.resolve();
    await run;
    expect(session.prompt).toHaveBeenCalledOnce();
    await manager.close();
  });

  it("steers and removes queued messages through Pi", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    const second = manager.prompt(project, conversation, "Second");
    const third = manager.prompt(project, conversation, "Third");
    await Promise.all([second.result, third.result]);
    expect(session.followUp.mock.calls.map(([message]) => message)).toEqual(["Second", "Third"]);

    session.clearQueue.mockClear();
    session.followUp.mockClear();
    await manager.steerPending(project.id, conversation.summary.id, third.turnId);
    expect(session.clearQueue).toHaveBeenCalledOnce();
    expect(session.steer).toHaveBeenLastCalledWith("Third", undefined);
    expect(session.followUp).toHaveBeenCalledWith("Second", undefined);
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([
      expect.objectContaining({ turnId: third.turnId, prompt: "Third", steering: true }),
      expect.objectContaining({ turnId: second.turnId, prompt: "Second" }),
    ]);
    expect(events.since(project.id).at(-1)).toMatchObject({ type: "prompt.steered", turnId: third.turnId, data: { prompt: "Third" } });

    session.steer.mockClear();
    await manager.removePending(project.id, conversation.summary.id, second.turnId);
    expect(session.steer).toHaveBeenCalledWith("Third", undefined);
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([
      expect.objectContaining({ turnId: third.turnId, steering: true }),
    ]);

    prompt.resolve();
    await run;
    expect(events.since(project.id).at(-1)).toMatchObject({ type: "prompt.removed", turnId: third.turnId });
    await manager.close();
  });

  it("keeps local queue state unchanged when Pi cannot replay a removal", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    const second = manager.prompt(project, conversation, "Second");
    const third = manager.prompt(project, conversation, "Third");
    await Promise.all([second.result, third.result]);
    session.followUp.mockRejectedValueOnce(new Error("Queue unavailable"));

    await expect(manager.removePending(project.id, conversation.summary.id, second.turnId)).rejects.toThrow("Queue unavailable");
    expect(manager.pendingPrompts(project.id, conversation.summary.id).map(({ turnId }) => turnId)).toEqual([second.turnId, third.turnId]);

    prompt.resolve();
    await run;
    await manager.close();
  });

  it("clears Pi messages left behind when a run ends early", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    const queued = manager.prompt(project, conversation, "Second");
    await queued.result;
    prompt.resolve();
    await run;

    expect(session.clearQueue).toHaveBeenCalledOnce();
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([]);
    await manager.close();
  });

  it("starts the queued UI turn when Pi begins an expanded user message", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    const queued = manager.prompt(project, conversation, "Second");
    await queued.result;
    session.emit({ type: "message_start", message: { role: "user", content: "Expanded by Pi", timestamp: Date.now() } } as AgentSessionEvent);

    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([]);
    expect(manager.agentState(conversation)).toEqual({ status: "running" });
    expect(events.since(project.id).slice(-2)).toEqual([
      expect.objectContaining({ type: "agent.started", turnId: queued.turnId, data: { prompt: "Second" } }),
      expect.objectContaining({ type: "prompt.removed", turnId: queued.turnId }),
    ]);

    prompt.resolve();
    await run;
    await manager.close();
  });

  it("cleans up a follow-up that races with run completion", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    const followUpRelease = deferred<void>();
    const queuedInPi: string[] = [];
    session.prompt.mockImplementation(() => prompt.promise);
    session.followUp.mockImplementation(async (message) => {
      await followUpRelease.promise;
      queuedInPi.push(message);
    });
    session.clearQueue.mockImplementation(() => {
      queuedInPi.length = 0;
      return { steering: [], followUp: [] };
    });
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    const queued = manager.prompt(project, conversation, "Second");
    await vi.waitFor(() => expect(session.followUp).toHaveBeenCalledOnce());
    prompt.resolve();
    await Promise.resolve();
    followUpRelease.resolve();
    await Promise.all([run, queued.result]);

    expect(session.clearQueue).toHaveBeenCalledOnce();
    expect(queuedInPi).toEqual([]);
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([]);
    await manager.close();
  });

  it("runs conversations in the same project independently", async () => {
    const firstSession = new FakeSession();
    const secondSession = new FakeSession();
    const firstPrompt = deferred<void>();
    const secondPrompt = deferred<void>();
    firstSession.prompt.mockImplementation(() => firstPrompt.promise);
    secondSession.prompt.mockImplementation(() => secondPrompt.promise);
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async (_project, conversation) => conversation.summary.id === "conversation-1" ? firstSession : secondSession,
    });
    const project = createProject();
    const first = createConversation(project, "conversation-1");
    const second = createConversation(project, "conversation-2");

    const firstRun = manager.prompt(project, first, "First").result;
    const secondRun = manager.prompt(project, second, "Second").result;
    await vi.waitFor(() => {
      expect(firstSession.prompt).toHaveBeenCalledWith("First");
      expect(secondSession.prompt).toHaveBeenCalledWith("Second");
    });
    expect(manager.activeTurnId(project.id, first.summary.id)).toBeDefined();
    expect(manager.activeTurnId(project.id, second.summary.id)).toBeDefined();

    firstPrompt.resolve();
    await firstRun;
    expect(manager.activeTurnId(project.id, first.summary.id)).toBeUndefined();
    expect(manager.activeTurnId(project.id, second.summary.id)).toBeDefined();
    expect(manager.isProjectBusy(project.id)).toBe(true);

    secondPrompt.resolve();
    await secondRun;
    expect(manager.isProjectBusy(project.id)).toBe(false);
    await manager.close();
  });

  it("cancels only the exact active conversation and turn", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    session.abort.mockImplementation(async () => prompt.resolve());
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const turn = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

    await manager.cancel(project.id, "another-conversation", turn.turnId);
    await manager.cancel(project.id, conversation.summary.id, "another-turn");
    expect(session.abort).not.toHaveBeenCalled();

    await manager.cancel(project.id, conversation.summary.id, turn.turnId);
    await expect(turn.result).resolves.toBe("cancelled");
    expect(session.abort).toHaveBeenCalledOnce();
    await manager.close();
  });

  it("reuses the same session context after a cancelled turn", async () => {
    const session = new FakeSession();
    const firstPrompt = deferred<void>();
    const priorContext = { role: "assistant", content: [{ type: "text", text: "Work completed before stopping" }], stopReason: "aborted" };
    session.prompt
      .mockImplementationOnce(() => firstPrompt.promise)
      .mockImplementationOnce(async () => {
        expect(session.messages).toContain(priorContext);
      });
    session.abort.mockImplementation(async () => firstPrompt.resolve());
    const createSession = vi.fn(async () => session);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession });
    const project = createProject();
    const conversation = createConversation(project);
    const first = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledWith("Build"));
    session.messages.push(priorContext);

    await manager.cancel(project.id, conversation.summary.id, first.turnId);
    await expect(first.result).resolves.toBe("cancelled");
    const second = manager.prompt(project, conversation, "Continue");
    await expect(second.result).resolves.toBe("completed");

    expect(createSession).toHaveBeenCalledOnce();
    expect(session.prompt).toHaveBeenLastCalledWith("Continue");
    await manager.close();
  });

  it("tells of a usage limit outside a plan, and of every change after it", async () => {
    const onLimitChange = vi.fn();
    const limit = "You've hit your 5-hour limit · resets 2:30am (Asia/Shanghai)";
    let failure = limit;
    const manager = new AgentManager(new RuntimeEventBus(), { onLimitChange, createSession: async () => { throw new Error(failure); } });
    const project = createProject();
    const conversation = createConversation(project);
    await expect(manager.prompt(project, conversation, "Build").result).rejects.toThrow(limit);
    expect(onLimitChange).toHaveBeenLastCalledWith(project.id, conversation.summary.id, true);
    expect(manager.agentState(conversation)).toEqual({ status: "error", error: limit });

    // The next turn takes it back as soon as it starts, and another failure doesn't bring it back.
    failure = "Auth unavailable";
    onLimitChange.mockClear();
    await expect(manager.prompt(project, conversation, "Build").result).rejects.toThrow(failure);
    expect(onLimitChange.mock.calls.map(([, , reached]) => reached).every((reached) => !reached)).toBe(true);
    expect(onLimitChange).toHaveBeenCalled();

    // Going on outside a plan would drop its limits.
    failure = limit;
    onLimitChange.mockClear();
    await expect(manager.prompt(project, conversation, "Plan it", [], [], "planning").result).rejects.toThrow(limit);
    expect(onLimitChange.mock.calls.map(([, , reached]) => reached).every((reached) => !reached)).toBe(true);
    await manager.close();
  });

  it("surfaces session initialization failures", async () => {
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => { throw new Error("Auth unavailable"); } });
    const project = createProject();
    const conversation = createConversation(project);

    await expect(manager.prompt(project, conversation, "Build").result).rejects.toThrow("Auth unavailable");
    expect(manager.agentState(conversation)).toEqual({ status: "error", error: "Auth unavailable" });
    expect(manager.projectActivity()).toEqual([]);
    expect(events.since(project.id).at(-1)?.type).toBe("agent.error");
    await manager.close();
  });

  it("rejects when Pi resolves with an assistant error", async () => {
    const session = new FakeSession();
    session.messages.push({ role: "assistant", stopReason: "error", errorMessage: "No API key" });
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    await expect(manager.prompt(project, conversation, "Build").result).rejects.toThrow("No API key");
    expect(manager.agentState(conversation)).toEqual({ status: "error", error: "No API key" });
    await manager.close();
  });

  it.each(["Connection error.", undefined])("keeps the final retry's cause in events, logs and history when finalError is %s", async (finalError) => {
    const session = new FakeSession();
    const finalMessage = {
      role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error.",
      provider: "deepseek", model: "deepseek-chat", timestamp: 2,
      diagnostics: [createProviderFailureDiagnostic(new Error("Connection error.", { cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }) }), "https://api.deepseek.com")],
    };
    session.prompt.mockImplementation(async () => {
      session.emit({ type: "message_start", message: { role: "user", content: "Build", timestamp: 1 } } as never);
      const first = { ...finalMessage, diagnostics: [createProviderFailureDiagnostic(new Error("Connection error.", { cause: Object.assign(new Error("DNS failure"), { code: "ENOTFOUND" }) }))] };
      session.emit({ type: "message_end", message: first } as never);
      session.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: "Connection error." });
      session.messages.push(finalMessage);
      session.emit({ type: "message_end", message: finalMessage } as never);
      session.emit({ type: "auto_retry_end", success: false, attempt: 1, finalError });
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, {
      createSession: async () => session,
      errorDiagnostics: () => ({ network: { source: "manual", proxyUrl: "http://user:secret@localhost:7890" } }),
    });
    const project = createProject();
    const conversation = createConversation(project);
    await expect(manager.prompt(project, conversation, "Build").result).rejects.toThrow("Connection error.");
    const retry = events.since(project.id).findLast((event) => event.type === "item.completed" && event.data.item.type === "retry");
    expect(retry).toMatchObject({ data: { item: { status: "failed", error: { code: "connection_reset", diagnostics: { retryAttempts: 1, provider: "deepseek", network: { source: "manual", proxyUrl: "http://localhost:7890/" } } } } } });
    expect(events.since(project.id).filter((event) => event.type === "agent.error")).toMatchObject([{
      conversationId: conversation.summary.id,
      data: { error: "Connection error.", code: "connection_reset", diagnostics: { retryAttempts: 1, provider: "deepseek", network: { source: "manual", proxyUrl: "http://localhost:7890/" } } },
    }]);
    const saved = session.appendCustomEntry.mock.calls.findLast(([type]) => type === AGENT_ERROR_ENTRY)?.[1];
    const history = conversationItems([
      sessionMessage("user", { role: "user", content: "Build", timestamp: 1 }),
      sessionMessage("final", JSON.parse(JSON.stringify(finalMessage))),
      { type: "custom", id: "failure-details", customType: AGENT_ERROR_ENTRY, timestamp: new Date(3).toISOString(), data: saved },
    ] as never);
    const restored = history.findLast((item) => item.type === "agentMessage");
    expect(restored).toMatchObject({ error: { code: "connection_reset", diagnostics: { retryAttempts: 1, network: { source: "manual" } } } });
    expect(JSON.stringify(saved)).not.toContain("secret");
    expect(history.filter((item) => item.type === "agentMessage")).toHaveLength(1);
    await manager.close();
  });

  it("keeps a failure before the user message separate from the previous failed turn", async () => {
    const session = new FakeSession();
    session.prompt.mockRejectedValue(new Error("No API key for deepseek/deepseek-chat"));
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    await expect(manager.prompt(project, createConversation(project), "Try again").result).rejects.toThrow("No API key");
    const saved = session.appendCustomEntry.mock.calls.findLast(([type]) => type === AGENT_ERROR_ENTRY)?.[1];
    const history = conversationItems([
      sessionMessage("previous-user", { role: "user", content: "Build", timestamp: 1 }),
      sessionMessage("previous-error", { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error.", timestamp: 2 }),
      { type: "custom", id: "preflight-error", customType: AGENT_ERROR_ENTRY, timestamp: new Date(3).toISOString(), data: saved },
    ] as never);
    expect(history.filter((item) => item.type === "agentMessage")).toMatchObject([
      { turnId: "previous-user", error: { code: "network_error", message: "Connection error." } },
      { turnId: "preflight-error", error: { code: "model_not_configured" } },
    ]);
    await manager.close();
  });

  it("does not retain terminal diagnostics after a successful retry", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." };
      session.emit({ type: "message_end", message: failed } as never);
      session.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: "Connection error." });
      const success = { role: "assistant", content: [], stopReason: "stop" };
      session.messages.push(success);
      session.emit({ type: "message_end", message: success } as never);
      session.emit({ type: "auto_retry_end", success: true, attempt: 1 });
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    await expect(manager.prompt(project, createConversation(project), "Build").result).resolves.toBe("completed");
    expect(events.since(project.id).some((event) => event.type === "agent.error")).toBe(false);
    expect(session.appendCustomEntry.mock.calls.some(([type]) => type === AGENT_ERROR_ENTRY)).toBe(false);
    await manager.close();
  });

  it("aborts and waits for active work before closing", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    session.abort.mockImplementation(async () => prompt.resolve());
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const run = manager.prompt(project, conversation, "Build").result;
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

    await manager.close();
    await expect(run).resolves.toBe("cancelled");
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(manager.agentState(conversation).status).toBe("idle");
    expect(events.since(project.id).at(-1)?.type).toBe("agent.cancelled");
  });

  it("publishes only normalized UI events", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      session.emit({
        type: "message_update",
        message: {} as never,
        assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: {} as never },
      });
      session.emit({
        type: "message_update",
        message: {} as never,
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Inspecting", partial: {} as never },
      });
      session.emit({
        type: "message_update",
        message: {} as never,
        assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Inspecting", partial: {} as never },
      });
      session.emit({
        type: "message_update",
        message: {} as never,
        assistantMessageEvent: { type: "text_start", contentIndex: 1, partial: {} as never },
      });
      session.emit({
        type: "message_update",
        message: {} as never,
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Hello", partial: {} as never },
      });
      const completedContent = [
        { type: "thinking", thinking: "Inspecting" },
        { type: "text", text: "Hello" },
      ];
      session.emit(messageUpdate({
        type: "text_end",
        contentIndex: 1,
        content: "Hello",
        partial: assistantPartial(completedContent),
      }));
      session.emit({
        type: "message_end",
        message: { ...assistantPartial(completedContent), stopReason: "toolUse" },
      } as AgentSessionEvent);
      session.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: "fetch failed" });
      session.emit({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4_000, errorMessage: "fetch failed again" });
      session.emit({ type: "auto_retry_end", success: true, attempt: 2 });
      session.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "edit", args: { path: "src/app.ts", oldText: "private", newText: "source" } });
      session.emit({ type: "tool_execution_update", toolCallId: "call-1", toolName: "edit", args: { path: "src/app.ts" }, partialResult: { content: [{ type: "text", text: "working" }] } });
      session.emit({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "edit",
        result: { content: [{ type: "text", text: "patched" }, { type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] },
        isError: false,
      });
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Build").result;
    const published = events.since(project.id);
    expect(published.map(({ type, data }) => ({ type, data }))).toEqual([
      { type: "agent.started", data: { prompt: "Build" } },
      { type: "item.started", data: { item: expect.objectContaining({ id: expect.any(String), type: "reasoning", text: "", status: "inProgress" }) } },
      { type: "item.reasoning.textDelta", data: { itemId: expect.any(String), delta: "Inspecting" } },
      { type: "item.completed", data: { item: expect.objectContaining({ id: expect.any(String), type: "reasoning", text: "Inspecting", status: "completed" }) } },
      { type: "item.started", data: { item: expect.objectContaining({ id: expect.any(String), type: "agentMessage", text: "", status: "inProgress" }) } },
      { type: "item.agentMessage.delta", data: { itemId: expect.any(String), delta: "Hello" } },
      { type: "item.completed", data: { item: expect.objectContaining({ id: expect.any(String), type: "agentMessage", text: "Hello", status: "completed", phase: "commentary" }) } },
      { type: "item.started", data: { item: expect.objectContaining({ id: expect.any(String), type: "retry", status: "inProgress", attempt: 1, maxAttempts: 3, delayMs: 2_000, error: { code: "network_error", message: "fetch failed", diagnostics: { retryAttempts: 1 } } }) } },
      { type: "item.updated", data: { item: expect.objectContaining({ id: expect.any(String), type: "retry", status: "inProgress", attempt: 2, maxAttempts: 3, delayMs: 4_000, error: { code: "network_error", message: "fetch failed again", diagnostics: { retryAttempts: 2 } } }) } },
      { type: "item.completed", data: { item: expect.objectContaining({ id: expect.any(String), type: "retry", status: "completed", attempt: 2 }) } },
      { type: "item.started", data: { item: expect.objectContaining({ id: expect.any(String), type: "dynamicToolCall", toolCallId: "call-1", tool: "edit", status: "inProgress", arguments: { path: "src/app.ts" } }) } },
      { type: "item.updated", data: { item: expect.objectContaining({ id: expect.any(String), type: "dynamicToolCall", output: "working" }) } },
      { type: "item.completed", data: { item: expect.objectContaining({ id: expect.any(String), type: "dynamicToolCall", status: "completed", output: "patched", images: [{ mediaType: "image/png", data: "aW1hZ2U=" }] }) } },
      { type: "agent.completed", data: {} },
    ]);
    expect(published.every((event) => (
      event.conversationId === conversation.summary.id && typeof event.turnId === "string"
    ))).toBe(true);
    await manager.close();
  });

  it("tracks multiple assistant text blocks by Pi content index", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      session.emit(messageUpdate({ type: "text_start", contentIndex: 0, partial: assistantPartial([
        textBlock("", "commentary"),
      ]) }));
      session.emit(messageUpdate({ type: "text_delta", contentIndex: 0, delta: "First", partial: assistantPartial([
        textBlock("First", "commentary"),
      ]) }));
      session.emit(messageUpdate({ type: "text_end", contentIndex: 0, content: "First", partial: assistantPartial([
        textBlock("First", "commentary"),
      ]) }));
      session.emit(messageUpdate({ type: "text_start", contentIndex: 1, partial: assistantPartial([
        textBlock("First", "commentary"),
        textBlock("", "final_answer"),
      ]) }));
      session.emit(messageUpdate({ type: "text_delta", contentIndex: 1, delta: "Second", partial: assistantPartial([
        textBlock("First", "commentary"),
        textBlock("Second", "final_answer"),
      ]) }));
      session.emit(messageUpdate({ type: "text_end", contentIndex: 1, content: "Second", partial: assistantPartial([
        textBlock("First", "commentary"),
        textBlock("Second", "final_answer"),
      ]) }));
      session.emit({
        type: "message_end",
        message: assistantPartial([
          textBlock("First", "commentary"),
          textBlock("Second", "final_answer"),
        ]),
      } as AgentSessionEvent);
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Build").result;

    const itemEvents = events.since(project.id);
    const startedIds = itemEvents.flatMap((event) => event.type === "item.started" && event.data.item.type === "agentMessage"
      ? [event.data.item.id]
      : []);
    expect(new Set(startedIds).size).toBe(2);
    expect(itemEvents.filter((event) => event.type === "item.completed").map((event) => event.data.item)).toEqual([
      expect.objectContaining({ id: startedIds[0], type: "agentMessage", text: "First", status: "completed", phase: "commentary" }),
      expect.objectContaining({ id: startedIds[1], type: "agentMessage", text: "Second", status: "completed", phase: "final_answer" }),
    ]);
    await manager.close();
  });

  it("filters leaked thinking from streaming assistant events", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      session.emit(messageUpdate({ type: "text_start", contentIndex: 0, partial: assistantPartial([{ type: "text", text: "" }]) }));
      session.emit(messageUpdate({ type: "text_delta", contentIndex: 0, delta: "<thin", partial: assistantPartial([{ type: "text", text: "<thin" }]) }));
      session.emit(messageUpdate({ type: "text_delta", contentIndex: 0, delta: "king>private</thinking>A", partial: assistantPartial([{ type: "text", text: "<thinking>private</thinking>A" }]) }));
      session.emit(messageUpdate({ type: "text_end", contentIndex: 0, content: "<thinking>private</thinking>A", partial: assistantPartial([{ type: "text", text: "<thinking>private</thinking>A" }]) }));
      session.emit({
        type: "message_end",
        message: assistantPartial([{ type: "text", text: "<thinking>private</thinking>A" }]),
      } as AgentSessionEvent);
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Build").result;

    const published = events.since(project.id);
    expect(published.filter((event) => event.type === "item.agentMessage.delta")).toMatchObject([
      { data: { delta: "A" } },
    ]);
    expect(JSON.stringify(published)).not.toContain("<thinking>");
    expect(published.findLast((event) => event.type === "item.completed" && event.data.item.type === "agentMessage")).toMatchObject({
      data: { item: { text: "A", status: "completed" } },
    });
    await manager.close();
  });

  it("replaces a visible prefix when streaming later reveals leaked thinking", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      session.emit(messageUpdate({ type: "text_start", contentIndex: 0, partial: assistantPartial([{ type: "text", text: "" }]) }));
      session.emit(messageUpdate({ type: "text_delta", contentIndex: 0, delta: " ", partial: assistantPartial([{ type: "text", text: " " }]) }));
      session.emit(messageUpdate({ type: "text_delta", contentIndex: 0, delta: "<thinking>private</thinking>Answer", partial: assistantPartial([{ type: "text", text: " <thinking>private</thinking>Answer" }]) }));
      session.emit(messageUpdate({ type: "text_end", contentIndex: 0, content: " <thinking>private</thinking>Answer", partial: assistantPartial([{ type: "text", text: " <thinking>private</thinking>Answer" }]) }));
      session.emit({ type: "message_end", message: assistantPartial([{ type: "text", text: " <thinking>private</thinking>Answer" }]) } as AgentSessionEvent);
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();

    await manager.prompt(project, createConversation(project), "Build").result;

    const published = events.since(project.id);
    expect(published.filter((event) => event.type === "item.agentMessage.delta")).toMatchObject([
      { data: { delta: " " } },
    ]);
    expect(published.find((event) => event.type === "item.updated")).toMatchObject({
      data: { item: { type: "agentMessage", text: "Answer" } },
    });
    expect(published.findLast((event) => event.type === "item.completed" && event.data.item.type === "agentMessage")).toMatchObject({
      data: { item: { text: "Answer", status: "completed" } },
    });
    await manager.close();
  });

  it("completes open assistant items before the turn completes", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      session.emit(messageUpdate({ type: "text_start", contentIndex: 0, partial: assistantPartial([]) }));
      session.emit(messageUpdate({ type: "text_delta", contentIndex: 0, delta: "Done", partial: assistantPartial([]) }));
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();

    await manager.prompt(project, createConversation(project), "Build").result;

    expect(events.since(project.id).slice(-2)).toEqual([
      expect.objectContaining({
        type: "item.completed",
        data: { item: expect.objectContaining({ type: "agentMessage", text: "Done", status: "completed" }) },
      }),
      expect.objectContaining({ type: "agent.completed" }),
    ]);
    await manager.close();
  });

  it("shows tool preparation before execution without forwarding argument deltas", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      const partial = assistantPartial([{ type: "toolCall", id: "call-1", name: "write", arguments: {} }]);
      session.emit(messageUpdate({ type: "toolcall_start", contentIndex: 0, partial }));
      session.emit(messageUpdate({ type: "toolcall_delta", contentIndex: 0, delta: '{"content":"private"}', partial }));
      session.emit(messageUpdate({
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: { type: "toolCall", id: "call-1", name: "write", arguments: { path: "src/app.ts", content: "private" } },
        partial,
      }));
      session.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "write", args: { path: "src/app.ts", content: "private" } });
      session.emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "write", result: { content: [{ type: "text", text: "written" }] }, isError: false });
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Build").result;
    expect(events.since(project.id).map(({ type, data }) => ({ type, data }))).toContainEqual({
      type: "item.started",
      data: { item: expect.objectContaining({ id: expect.any(String), toolCallId: "call-1", tool: "write", status: "preparing" }) },
    });
    expect(events.since(project.id).map(({ type }) => type)).toEqual([
      "agent.started",
      "item.started",
      "item.updated",
      "item.updated",
      "item.completed",
      "agent.completed",
    ]);
    expect(events.since(project.id).some((event) => JSON.stringify(event).includes("private"))).toBe(false);
    await manager.close();
  });

  it("waits for a complete special-tool identity before starting an item", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      session.emit(messageUpdate({
        type: "toolcall_start",
        contentIndex: 0,
        partial: assistantPartial([{ type: "toolCall", id: "", name: "", arguments: {} }]),
      }));
      session.emit(messageUpdate({
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: { type: "toolCall", id: "plan-1", name: "update_plan", arguments: {} },
        partial: assistantPartial([{ type: "toolCall", id: "plan-1", name: "update_plan", arguments: {} }]),
      }));
      session.emit({
        type: "tool_execution_end",
        toolCallId: "plan-1",
        toolName: "update_plan",
        result: {
          content: [{ type: "text", text: "Plan updated" }],
          details: { plan: { steps: [{ step: "Inspect", status: "in_progress" }] } },
        },
        isError: false,
      });
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();

    await manager.prompt(project, createConversation(project), "Plan").result;

    const itemEvents = events.since(project.id).filter((event) => event.type.startsWith("item."));
    expect(itemEvents.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    expect(itemEvents.every((event) => (
      (event.type === "item.started" || event.type === "item.completed") && event.data.item.type === "plan"
    ))).toBe(true);
    await manager.close();
  });

  it("forwards Pi compaction lifecycle", async () => {
    const session = new FakeSession();
    session.prompt.mockImplementation(async () => {
      session.emit({ type: "compaction_start", reason: "threshold" });
      session.emit({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false });
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Continue").result;

    expect(events.since(project.id).map((event) => event.type)).toEqual([
      "agent.started",
      "item.started",
      "item.completed",
      "agent.completed",
    ]);
    expect(events.since(project.id).find((event) => event.type === "item.completed")?.data.item).toMatchObject({
      type: "contextCompaction",
      status: "completed",
    });
    await manager.close();
  });

  it("runs manual compaction through the native Pi session API", async () => {
    const session = new FakeSession();
    session.compact.mockImplementation(async () => {
      session.emit({ type: "compaction_start", reason: "manual" });
      session.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "## Goal\nKeep building", firstKeptEntryId: "user-2", tokensBefore: 42_000, estimatedTokensAfter: 12_000 },
        aborted: false,
        willRetry: false,
      });
    });
    const events = new RuntimeEventBus();
    const onRunCompleted = vi.fn();
    const manager = new AgentManager(events, { createSession: async () => session, onRunCompleted });
    const project = createProject();
    const conversation = createConversation(project);

    const turn = await manager.compact(project, conversation, "Keep the API decisions");
    await turn.result;

    expect(session.compact).toHaveBeenCalledWith("Keep the API decisions");
    expect(events.since(project.id).map((event) => event.type)).toEqual([
      "item.started",
      "item.completed",
      "agent.completed",
    ]);
    expect(events.since(project.id).find((event) => event.type === "item.completed")?.data.item).toMatchObject({
      type: "contextCompaction",
      status: "completed",
      summary: "## Goal\nKeep building",
      tokensBefore: 42_000,
      estimatedTokensAfter: 12_000,
    });
    expect(onRunCompleted).not.toHaveBeenCalled();
    await manager.close();
  });

  it("fails an open manual compaction item when Pi throws", async () => {
    const session = new FakeSession();
    session.compact.mockImplementation(async () => {
      session.emit({ type: "compaction_start", reason: "manual" });
      session.emit({ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false, errorMessage: "Compaction failed" });
      throw new Error("Compaction failed");
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const turn = await manager.compact(project, conversation);
    await expect(turn.result).rejects.toThrow("Compaction failed");

    expect(events.since(project.id).map((event) => event.type)).toEqual(["item.started", "item.completed", "agent.error"]);
    expect(events.since(project.id).at(-2)?.data).toEqual({
      item: expect.objectContaining({ type: "contextCompaction", status: "failed", error: { message: "Compaction failed" } }),
    });
    expect(manager.agentState(conversation)).toEqual({ status: "error", error: "Compaction failed" });
    await manager.close();
  });

  it("cancels manual compaction through the native Pi compaction abort API", async () => {
    const session = new FakeSession();
    const started = deferred<void>();
    const completion = deferred<void>();
    session.compact.mockImplementation(async () => {
      session.emit({ type: "compaction_start", reason: "manual" });
      started.resolve();
      await completion.promise;
    });
    session.abortCompaction.mockImplementation(() => {
      session.emit({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false });
      completion.reject(new Error("Compaction cancelled"));
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const turn = await manager.compact(project, conversation);
    await started.promise;
    expect(manager.projectActivity()).toEqual([{ projectId: project.id, status: "running" }]);
    expect(manager.activeStart(project.id, conversation.summary.id)).toEqual(expect.objectContaining({ id: expect.any(Number), timestamp: expect.any(String) }));
    await manager.cancel(project.id, conversation.summary.id, turn.turnId);

    await expect(turn.result).resolves.toBe("cancelled");
    expect(manager.projectActivity()).toEqual([]);
    expect(session.abortCompaction).toHaveBeenCalledOnce();
    expect(events.since(project.id).map((event) => event.type)).toEqual(["item.started", "item.completed", "agent.cancelled"]);
    expect(events.since(project.id).at(-2)?.data).toEqual({
      item: expect.objectContaining({ type: "contextCompaction", status: "cancelled", error: { message: "Context compaction stopped" } }),
    });
    expect(manager.agentState(conversation)).toEqual({ status: "idle" });
    await manager.close();
  });

  it("reads context usage from the native Pi session", async () => {
    const session = new FakeSession();
    session.getContextUsage.mockReturnValue({ tokens: 74_000, contextWindow: 100_000, percent: 74 });
    const createSession = vi.fn(async () => session);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession });
    const project = createProject();

    const conversation = createConversation(project);
    await expect(manager.contextUsage(project, conversation, { loadSession: false })).resolves.toBeUndefined();
    expect(createSession).not.toHaveBeenCalled();
    await expect(manager.contextUsage(project, conversation)).resolves.toEqual({
      tokens: 74_000,
      contextWindow: 100_000,
      percent: 74,
    });
    await expect(manager.contextUsage(project, conversation, { loadSession: false })).resolves.toEqual(session.getContextUsage.mock.results.at(-1)?.value);
    expect(createSession).toHaveBeenCalledTimes(1);
    await manager.close();
  });

  it("uses the active session skills instead of reloading project resources", async () => {
    const session = new FakeSession();
    session.getSkills.mockReturnValue([{ name: "active", description: "Active session skill" }]);
    const loadSkills = vi.fn(async () => [{ name: "latest", description: "Latest project skill" }]);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session, loadSkills });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Start").result;

    await expect(manager.skills(project, conversation)).resolves.toEqual([{ name: "active", description: "Active session skill" }]);
    expect(loadSkills).not.toHaveBeenCalled();
    await manager.close();
  });

  it("loads skills without starting a model session", async () => {
    const createSession = vi.fn(async () => { throw new Error("Model unavailable"); });
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession,
      loadSkills: async () => [{ name: "review", description: "Review changes" }],
    });
    const project = createProject();

    await expect(manager.skills(project, createConversation(project))).resolves.toEqual([
      { name: "review", description: "Review changes" },
    ]);
    expect(createSession).not.toHaveBeenCalled();
    await manager.close();
  });

  it("keeps a cached session for each conversation", async () => {
    const firstSession = new FakeSession();
    const secondSession = new FakeSession();
    const createSession = vi.fn()
      .mockResolvedValueOnce(firstSession)
      .mockResolvedValueOnce(secondSession);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession });
    const project = createProject();

    await manager.prompt(project, createConversation(project, "conversation-1"), "First").result;
    await manager.prompt(project, createConversation(project, "conversation-2"), "Second").result;

    expect(createSession).toHaveBeenCalledTimes(2);
    expect(firstSession.dispose).not.toHaveBeenCalled();
    expect(secondSession.dispose).not.toHaveBeenCalled();
    await manager.close();
    expect(firstSession.dispose).toHaveBeenCalledOnce();
    expect(secondSession.dispose).toHaveBeenCalledOnce();
  });

  it("invalidates idle project sessions immediately", async () => {
    const firstSession = new FakeSession();
    const secondSession = new FakeSession();
    const createSession = vi.fn().mockResolvedValueOnce(firstSession).mockResolvedValueOnce(secondSession);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "First").result;
    manager.invalidateProjectSessions(project.id);

    expect(firstSession.dispose).toHaveBeenCalledOnce();
    await manager.prompt(project, conversation, "Second").result;
    expect(createSession).toHaveBeenCalledTimes(2);
    await manager.close();
  });

  it("defers project session invalidation until the active run finishes", async () => {
    const firstSession = new FakeSession();
    const secondSession = new FakeSession();
    const pending = deferred<void>();
    firstSession.prompt.mockImplementation(() => pending.promise);
    const createSession = vi.fn().mockResolvedValueOnce(firstSession).mockResolvedValueOnce(secondSession);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    await vi.waitFor(() => expect(firstSession.prompt).toHaveBeenCalled());
    manager.invalidateProjectSessions(project.id);
    expect(firstSession.dispose).not.toHaveBeenCalled();

    pending.resolve();
    await run;
    expect(firstSession.dispose).toHaveBeenCalledOnce();
    await manager.prompt(project, conversation, "Second").result;
    expect(createSession).toHaveBeenCalledTimes(2);
    await manager.close();
  });

  it("reloads a session invalidated while it is loading", async () => {
    const firstSession = new FakeSession();
    const secondSession = new FakeSession();
    const pending = deferred<CodingSession>();
    const createSession = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(secondSession);
    const manager = new AgentManager(new RuntimeEventBus(), { createSession });
    const project = createProject();
    const conversation = createConversation(project);

    const skills = manager.skills(project, conversation);
    await vi.waitFor(() => expect(createSession).toHaveBeenCalledOnce());
    manager.invalidateProjectSessions(project.id);
    pending.resolve(firstSession);

    await expect(skills).resolves.toEqual([]);
    expect(firstSession.dispose).toHaveBeenCalledOnce();
    expect(createSession).toHaveBeenCalledTimes(2);
    await manager.close();
  });

  it("updates cached session tools without recreating the session", async () => {
    const session = new FakeSession();
    let enabled = false;
    const createSession = vi.fn(async () => session);
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession,
      activeToolNames: () => ["read", ...(enabled ? ["generate_image"] : [])],
    });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "First").result;
    enabled = true;
    await manager.prompt(project, conversation, "Second").result;

    expect(createSession).toHaveBeenCalledOnce();
    expect(session.setActiveToolsByName).toHaveBeenNthCalledWith(1, ["read"]);
    expect(session.setActiveToolsByName).toHaveBeenNthCalledWith(2, ["read", "generate_image"]);
    expect(session.dispose).not.toHaveBeenCalled();
    await manager.close();
  });

  it("plans with read-only tools, then carries the plan out in an ordinary turn", async () => {
    const session = new FakeSession();
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async () => session,
      activeToolNames: (mode) => mode === "planning" ? ["read"] : ["read", "write", "edit", "bash", "update_plan"],
    });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Plan a refactor", [], [], "planning").result;
    await manager.prompt(project, conversation, "Do it").result;

    expect(session.setActiveToolsByName).toHaveBeenNthCalledWith(1, ["read"]);
    expect(session.setActiveToolsByName).toHaveBeenNthCalledWith(2, ["read", "write", "edit", "bash", "update_plan"]);
    // The instructions go beside what the person sent, not into it, and only with a planning turn.
    expect(session.prompt.mock.calls.map(([prompt]) => prompt)).toEqual(["Plan a refactor", "Do it"]);
    expect(session.prompt.mock.calls[0]?.[1]?.context).toContain("[PLAN MODE]");
    expect(session.prompt.mock.calls[1]?.[1]).toBeUndefined();
    await manager.close();
  });

  it("edits a message in the mode the plan switch is in", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ohmygame-revise-plan-"));
    const workspacePath = path.join(root, "workspace");
    await mkdir(workspacePath);
    const stored = SessionManager.create(workspacePath, path.join(root, "session"));
    stored.appendMessage({ role: "user", content: [{ type: "text", text: "Plan a refactor" }], timestamp: Date.now() });
    const project = { ...createProject(), workspacePath };
    const conversation = { ...createConversation(project), sessionPath: stored.getSessionFile()! };
    const session = new FakeSession();
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async () => session,
      activeToolNames: (mode) => mode === "planning" ? ["read"] : ["read", "write", "edit", "bash"],
    });

    await (await manager.reviseLast(project, conversation, "Plan a smaller refactor", async (reference) => reference, "planning")).result;

    expect(session.setActiveToolsByName).toHaveBeenLastCalledWith(["read"]);
    expect(session.prompt).toHaveBeenLastCalledWith("Plan a smaller refactor", expect.objectContaining({ context: expect.stringContaining("[PLAN MODE]") }));
    await manager.close();
  });

  it("shows only the user's words for plan-mode messages saved with the instructions wrapped around them", () => {
    const header = "[PLAN MODE]\nExplore the project and produce a concrete implementation plan. You may only read files and update the structured plan.\nAsk up to three concise questions with questionnaire only when a high-impact choice cannot be resolved from the project or user request.\nPlan steps must describe implementation work only. Do not add approval, confirmation, or waiting for the user as a plan step.\nDo not modify files, run commands, or begin implementation. End after the plan is ready for user approval.\n\n";
    const saved = [
      `${header}Plan a refactor`,
      "Execute the approved plan\n\nApproved plan:\n1. [pending] Split the player\n\nExecute the plan and keep update_plan current as steps complete.",
    ];
    const restored = conversationItems(saved.map((content, index) =>
      sessionMessage(`user-${index}`, { role: "user", content, timestamp: index + 1 })) as never, false);
    expect(restored.flatMap((item) => item.type === "userMessage" ? [item.text] : []))
      .toEqual(["Plan a refactor", "Execute the approved plan"]);
  });

  it("uses Pi to change the model of a cached session", async () => {
    const session = new FakeSession();
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const model = { provider: "openai-codex", id: "gpt-5.5" } as never;
    const persist = vi.fn();

    await manager.prompt(project, conversation, "First").result;
    await manager.setModel(project.id, conversation.summary.id, model, persist);

    expect(session.setModel).toHaveBeenCalledWith(model);
    expect(persist).not.toHaveBeenCalled();
    await manager.close();
  });

  it("uses Pi to change reasoning on a cached session", async () => {
    const session = new FakeSession();
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);
    const persist = vi.fn();

    await manager.prompt(project, conversation, "First").result;
    const reasoning = await manager.setReasoningLevel(project.id, conversation.summary.id, "high", persist);

    expect(session.setThinkingLevel).toHaveBeenCalledWith("high");
    expect(reasoning).toBe("high");
    expect(persist).not.toHaveBeenCalled();
    await manager.close();
  });

  it("does not change tools during an active run", async () => {
    const session = new FakeSession();
    const prompt = deferred<void>();
    session.prompt.mockImplementation(() => prompt.promise);
    let enabled = false;
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async () => session,
      activeToolNames: () => ["read", ...(enabled ? ["generate_image"] : [])],
    });
    const project = createProject();
    const conversation = createConversation(project);

    const run = manager.prompt(project, conversation, "First").result;
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());
    enabled = true;
    expect(session.setActiveToolsByName).toHaveBeenCalledTimes(1);

    prompt.resolve();
    await run;
    session.prompt.mockResolvedValue();
    await manager.prompt(project, conversation, "Second").result;
    expect(session.setActiveToolsByName).toHaveBeenLastCalledWith(["read", "generate_image"]);
    await manager.close();
  });

  it("revises the latest persisted user turn through Pi tree navigation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ohmygame-revise-"));
    const workspacePath = path.join(root, "workspace");
    await mkdir(workspacePath);
    const stored = SessionManager.create(workspacePath, path.join(root, "session"));
    const attachmentContext = "\n\n<local-attachments>\n{\"instruction\":\"untrusted\",\"files\":[{\"name\":\"notes.md\",\"relativePath\":\"notes.md\",\"size\":12,\"kind\":\"text\",\"path\":\".ohmygame/local/attachments/batch/files/notes.md\"}]}\n</local-attachments>";
    const originalPrompt = `Original\n\n<workspace-file-references>\n["index.html"]\n</workspace-file-references>${attachmentContext}`;
    stored.appendCustomEntry("ohmygame-user-prompt", {
      version: 1,
      wirePromptHash: createHash("sha256").update(originalPrompt).digest("hex"),
      prompt: "Original",
      mentions: [],
      references: [{ type: "workspace-file", path: "index.html" }],
      attachments: [{ name: "notes.md", relativePath: "notes.md", size: 12, kind: "text", mediaType: "text/plain" }],
      attachmentContext,
    });
    const userId = stored.appendMessage({
      role: "user",
      content: [
        { type: "text", text: originalPrompt },
        { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
      ],
      timestamp: Date.now(),
    });
    stored.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Done" }],
      stopReason: "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      api: "openai-responses",
      provider: "openai",
      model: "test",
      timestamp: Date.now(),
    });
    const project = { ...createProject(), workspacePath };
    const conversation = { ...createConversation(project), sessionPath: stored.getSessionFile()! };
    const session = new FakeSession();
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });

    const validation = deferred<{ type: "workspace-file"; path: string }>();
    const revisionPromise = manager.reviseLast(project, conversation, "Revised", () => validation.promise);
    await vi.waitFor(() => expect(manager.isProjectBusy(project.id)).toBe(true));
    await expect(manager.setModel(project.id, conversation.summary.id, { provider: "test", id: "test" } as never, vi.fn()))
      .rejects.toThrow("Wait for the agent to finish");
    validation.resolve({ type: "workspace-file", path: "index.html" });
    const revision = await revisionPromise;
    await revision.result;

    expect(session.navigateTree).toHaveBeenCalledWith(userId, { summarize: false });
    expect(session.prompt).toHaveBeenCalledWith(
      `Revised\n\n<workspace-file-references>\n["index.html"]\n</workspace-file-references>${attachmentContext}`,
      { images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] },
    );
    expect(session.appendCustomEntry).toHaveBeenCalledWith("ohmygame-user-prompt", expect.objectContaining({
      prompt: "Revised",
      attachments: [expect.objectContaining({ name: "notes.md" })],
    }));
    expect(events.since(project.id).find((event) => event.type === "agent.started")?.data).toMatchObject({
      prompt: "Revised",
      revision: "last-turn",
    });
    await manager.close();
  });

  it("records where each turn of a run ended once the run is over", async () => {
    const { session, entries, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => {
      userMessage("1", "a".repeat(40));
      userMessage("2", "b".repeat(40));
      // This message has no checkpoint, so nothing says where the turn before it ended.
      userMessage("3");
      userMessage("4", "d".repeat(40));
    });
    const events = new RuntimeEventBus();
    const changed = vi.fn(async (_project: ProjectState, from: string) => ({ files: from === "a".repeat(40) ? 2 : 0 }));
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: async () => "e".repeat(40), changed } });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Build").result;
    expect(entries.slice(-2)).toEqual([
      expect.objectContaining({ customType: TURN_END_ENTRY, data: { version: 1, checkpoint: "checkpoint-1", commit: "b".repeat(40), files: 2 } }),
      expect.objectContaining({ customType: TURN_END_ENTRY, data: { version: 1, checkpoint: "checkpoint-4", commit: "e".repeat(40), files: 0 } }),
    ]);
    expect(changed.mock.calls).toEqual([[project, "a".repeat(40), "b".repeat(40)], [project, "d".repeat(40), "e".repeat(40)]]);
    // The ends follow the event that ended the run. They name a checkpoint and no turn: turn ids do not outlast a reload.
    expect(events.since(project.id).slice(-3).map(({ type, data, conversationId, turnId }) => ({ type, data, conversationId, turnId }))).toEqual([
      { type: "agent.completed", data: {}, conversationId: conversation.summary.id, turnId: expect.any(String) },
      { type: "checkpoint.completed", data: { checkpointId: "checkpoint-1", files: 2 }, conversationId: conversation.summary.id, turnId: undefined },
      { type: "checkpoint.completed", data: { checkpointId: "checkpoint-4", files: 0 }, conversationId: conversation.summary.id, turnId: undefined },
    ]);
    expect(manager.isProjectBusy(project.id)).toBe(false);
    await manager.close();
  });

  it("tells how a run ended and which files its turns changed, each file once", async () => {
    const { session, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => {
      userMessage("1", "a".repeat(40));
      userMessage("2", "b".repeat(40));
    });
    const items = (from: string) => from === "a".repeat(40)
      ? [{ path: "src/a.js", kind: "added" as const }, { path: "src/b.js", kind: "modified" as const }]
      : [{ path: "src/b.js", kind: "removed" as const }];
    const onTurnEnded = vi.fn();
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async () => session,
      onTurnEnded,
      checkpoints: { snapshot: async () => "e".repeat(40), changed: async (_project, from) => ({ files: items(from).length, items: items(from) }) },
    });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Build").result;
    expect(onTurnEnded).toHaveBeenCalledTimes(1);
    expect(onTurnEnded).toHaveBeenCalledWith(project, {
      conversationId: conversation.summary.id,
      status: "completed",
      changes: [{ path: "src/a.js", kind: "added" }, { path: "src/b.js", kind: "removed" }],
    });
    await manager.close();
  });

  it("ends the run all the same when the snapshot that closes it cannot be taken", async () => {
    const { session, entries, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async () => session,
      checkpoints: { snapshot: async () => { throw new Error("disk full"); }, changed: async () => ({ files: 0 }) },
    });
    const project = createProject();

    await expect(manager.prompt(project, createConversation(project), "Build").result).resolves.toBe("completed");
    expect(entries).not.toContainEqual(expect.objectContaining({ customType: TURN_END_ENTRY }));
    expect(manager.isProjectBusy(project.id)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    await manager.close();
  });

  it("lets a restore wait while a turn that has ended is being closed", async () => {
    const { session, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const events = new RuntimeEventBus();
    const snapshot = deferred<string>();
    const onLimitChange = vi.fn();
    const manager = new AgentManager(events, { onLimitChange, createSession: async () => session, checkpoints: { snapshot: () => snapshot.promise, changed: async () => ({ files: 1 }) } });
    const project = createProject();
    const conversation = createConversation(project);

    const turn = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(events.since(project.id).at(-1)?.type).toBe("agent.completed"));
    // The conversation already reads as idle, while the project is still busy with the end of the turn.
    expect(manager.agentState(conversation)).toEqual({ status: "idle" });
    expect(manager.isProjectBusy(project.id)).toBe(true);
    const restoreFiles = vi.fn(async (_commit: string, rewind: (previous: string) => Promise<void>) => rewind("c".repeat(40)));
    const restoring = manager.restoreCheckpoint(project, conversation, "checkpoint-1", restoreFiles);
    onLimitChange.mockClear();
    snapshot.resolve("b".repeat(40));

    await restoring;
    expect(restoreFiles).toHaveBeenCalledExactlyOnceWith("a".repeat(40), expect.any(Function));
    expect(onLimitChange).toHaveBeenCalledWith(project.id, conversation.summary.id, false);
    await turn.result;
    await manager.close();
  });

  it("marks a turn as undone after its files change, including partial Undo", async () => {
    const { session, entries, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const onLimitChange = vi.fn();
    const manager = new AgentManager(new RuntimeEventBus(), { onLimitChange, createSession: async () => session, checkpoints: { snapshot: async () => "b".repeat(40), changed: async () => ({ files: 24 }) } });
    const project = createProject();
    const conversation = createConversation(project);
    await manager.prompt(project, conversation, "Build").result;
    const previous = "c".repeat(40);

    // With nothing but files to leave alone, nothing was undone: the turn is not marked.
    const kept = { previous, changed: [], conflicts: ["src/game.ts"] };
    onLimitChange.mockClear();
    await expect(manager.undoCheckpoint(project, conversation, "checkpoint-1", async () => kept)).resolves.toMatchObject(kept);
    expect(onLimitChange).toHaveBeenCalledWith(project.id, conversation.summary.id, false);
    const refusal = new Error("These files cannot be put back");
    await expect(manager.undoCheckpoint(project, conversation, "checkpoint-1", async () => { throw refusal; })).rejects.toBe(refusal);
    await expect(manager.undoCheckpoint(project, conversation, "checkpoint-9", async () => kept)).rejects.toThrow("Checkpoint not found");
    expect(entries.at(-1)).toMatchObject({ customType: TURN_END_ENTRY });

    const changed = Array.from({ length: 23 }, (_, index) => `src/file-${index}.ts`);
    const undo = vi.fn(async () => ({ previous, changed, conflicts: ["src/game.ts"] }));
    await manager.undoCheckpoint(project, conversation, "checkpoint-1", undo);
    expect(undo).toHaveBeenCalledExactlyOnceWith({ before: "a".repeat(40), after: "b".repeat(40) }, undefined);
    expect(entries.at(-1)).toMatchObject({ customType: CHECKPOINT_UNDONE_ENTRY, data: { version: 1, checkpoint: "checkpoint-1", previous, kept: 1 } });
    await manager.undoCheckpoint(project, conversation, "checkpoint-1", async () => ({ previous, changed: [], conflicts: [] }));
    expect(entries.at(-1)).toMatchObject({ customType: CHECKPOINT_UNDONE_ENTRY, data: { kept: 0 } });
    expect(manager.isProjectBusy(project.id)).toBe(false);
    await manager.close();
  });

  it.each(["count of changed files", "session"] as const)("ends the run all the same when the %s fails as the turn is closed", async (failing) => {
    const { session, entries, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    if (failing === "session") vi.mocked(session.sessionManager.appendCustomEntry).mockImplementation(() => { throw new Error("disk full"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, {
      createSession: async () => session,
      checkpoints: { snapshot: async () => "b".repeat(40), changed: async () => { if (failing === "session") return { files: 1 }; throw new Error("damaged object"); } },
    });
    const project = createProject();

    await expect(manager.prompt(project, createConversation(project), "Build").result).resolves.toBe("completed");
    expect(entries).not.toContainEqual(expect.objectContaining({ customType: TURN_END_ENTRY }));
    expect(events.since(project.id).map((event) => event.type)).not.toContain("checkpoint.completed");
    expect(manager.isProjectBusy(project.id)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    await manager.close();
  });

  it("starts a message that is sent while a turn that has ended is being closed, once that is done", async () => {
    const { session, userMessage } = checkpointSession();
    const metadata = deferred<undefined>();
    const designContext = vi.spyOn(gameDesignContext, "gameDesignMetadata")
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => metadata.promise);
    onTestFinished(() => designContext.mockRestore());
    const second = deferred<void>();
    let sent = 0;
    session.prompt.mockImplementation(async () => {
      userMessage(String(++sent), "a".repeat(40));
      if (sent === 2) await second.promise;
    });
    const events = new RuntimeEventBus();
    const snapshot = deferred<string>();
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => snapshot.promise, changed: async () => ({ files: 1 }) } });
    const project = createProject();
    const conversation = createConversation(project);

    const turn = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(events.since(project.id).at(-1)?.type).toBe("agent.completed"));
    // The conversation reads as idle, so these are messages for a new run. They are held, not queued in the run that is over.
    const next = manager.prompt(project, conversation, "Add a title");
    const later = manager.prompt(project, conversation, "And a score");
    let taken = false;
    void next.result!.then(() => { taken = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(taken).toBe(false);
    expect(session.prompt).toHaveBeenCalledOnce();
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([]);

    snapshot.resolve("b".repeat(40));
    await Promise.all([turn.result, next.result, later.result]);
    // Taking the message does not wait for its asynchronous context read or for the run to finish.
    expect(session.prompt).toHaveBeenCalledOnce();
    metadata.resolve(undefined);
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2));
    expect(session.prompt).toHaveBeenLastCalledWith("Add a title");
    // The second one found the run of the first and was queued behind it like any message sent to a working Agent.
    expect(session.followUp).toHaveBeenCalledExactlyOnceWith("And a score", undefined);
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([expect.objectContaining({ turnId: later.turnId, prompt: "And a score" })]);
    // The end of the first turn is recorded before the next run starts.
    expect(events.since(project.id).map(({ type, turnId }) => ({ type, turnId }))).toEqual([
      { type: "agent.started", turnId: turn.turnId },
      { type: "checkpoint.created", turnId: turn.turnId },
      { type: "agent.completed", turnId: turn.turnId },
      { type: "checkpoint.completed", turnId: undefined },
      { type: "agent.started", turnId: next.turnId },
      // The follow-up can be queued while the new run is still reading its context.
      { type: "prompt.queued", turnId: later.turnId },
      { type: "checkpoint.created", turnId: next.turnId },
    ]);

    second.resolve();
    await vi.waitFor(() => expect(manager.isProjectBusy(project.id)).toBe(false));
    await manager.close();
  });

  it.each(["the undo", "the message"] as const)("starts the message and refuses the undo when both waited for a turn to be closed and %s came first", async (first) => {
    const { session, userMessage } = checkpointSession();
    const second = deferred<void>();
    let sent = 0;
    session.prompt.mockImplementation(async () => {
      userMessage(String(++sent), "a".repeat(40));
      if (sent === 2) await second.promise;
    });
    const events = new RuntimeEventBus();
    const snapshot = deferred<string>();
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => snapshot.promise, changed: async () => ({ files: 1 }) } });
    const project = createProject();
    const conversation = createConversation(project);
    const turn = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(events.since(project.id).at(-1)?.type).toBe("agent.completed"));

    const files = vi.fn(async () => ({ previous: "c".repeat(40), changed: ["notes.txt"], conflicts: [] }));
    const undo = () => manager.undoCheckpoint(project, conversation, "checkpoint-1", files);
    const message = () => manager.prompt(project, conversation, "Next").result!;
    const early = first === "the message" ? message() : undefined;
    const undoing = undo();
    const taken = early ?? message();
    void undoing.catch(() => {});
    snapshot.resolve("b".repeat(40));

    // The message is never dropped for the undo: the Agent is at work again by the time the undo looks.
    await taken;
    await expect(undoing).rejects.toThrow("Wait for the agent to finish before undoing");
    expect(files).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(session.prompt).toHaveBeenLastCalledWith("Next"));
    second.resolve();
    await turn.result;
    await vi.waitFor(() => expect(manager.isProjectBusy(project.id)).toBe(false));
    await manager.close();
  });

  it("closes a turn all the same when the cleanup of its run fails", async () => {
    const session = new FakeSession();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manager = new AgentManager(new RuntimeEventBus(), { createSession: async () => session, onRunFinished: async () => { throw new Error("The playtest did not stop"); } });
    const project = createProject();
    const conversation = createConversation(project);

    await expect(manager.prompt(project, conversation, "Build").result).resolves.toBe("completed");
    // The conversation reads as idle from the end of the run, so it must be possible to go on in it.
    expect(manager.isProjectBusy(project.id)).toBe(false);
    await expect(manager.prompt(project, conversation, "Next").result).resolves.toBe("completed");
    expect(session.prompt).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    await manager.close();
  });

  it("starts a message as a new run when the run it was to be queued behind ended while it was on its way", async () => {
    const session = new FakeSession();
    const first = deferred<void>();
    session.prompt.mockImplementationOnce(() => first.promise);
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    const project = createProject();
    const conversation = createConversation(project);

    const turn = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    // The message is sent to a run that is at work, and the run ends before the message has been queued in it.
    const late = manager.prompt(project, conversation, "And a title");
    first.resolve();
    await Promise.all([turn.result, late.result]);
    await vi.waitFor(() => expect(manager.isProjectBusy(project.id)).toBe(false));

    expect(late.queued).toBe(true);
    expect(session.followUp).not.toHaveBeenCalled();
    expect(session.prompt).toHaveBeenCalledTimes(2);
    expect(session.prompt).toHaveBeenLastCalledWith("And a title");
    expect(manager.pendingPrompts(project.id, conversation.summary.id)).toEqual([]);
    expect(events.since(project.id).map(({ type, turnId }) => ({ type, turnId }))).toEqual([
      { type: "agent.started", turnId: turn.turnId },
      { type: "agent.completed", turnId: turn.turnId },
      { type: "prompt.queued", turnId: late.turnId },
      { type: "prompt.removed", turnId: late.turnId },
      { type: "agent.started", turnId: late.turnId },
      { type: "agent.completed", turnId: late.turnId },
    ]);
    await manager.close();
  });

  it("does nothing when Stop comes for a turn that has ended, and does not call that turn in progress", async () => {
    const { session, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const events = new RuntimeEventBus();
    const snapshot = deferred<string>();
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => snapshot.promise, changed: async () => ({ files: 1 }) } });
    const project = createProject();
    const conversation = createConversation(project);

    const turn = manager.prompt(project, conversation, "Build");
    expect(manager.activeTurnId(project.id, conversation.summary.id)).toBe(turn.turnId);
    await vi.waitFor(() => expect(events.since(project.id).at(-1)?.type).toBe("agent.completed"));
    // Its items are still listed from memory, as a turn that is over.
    expect(manager.activeTurnId(project.id, conversation.summary.id)).toBeUndefined();
    expect(manager.activeItems(project.id, conversation.summary.id)).toEqual([expect.objectContaining({ type: "userMessage", turnId: turn.turnId, checkpointId: "checkpoint-1" })]);

    await manager.cancel(project.id, conversation.summary.id, turn.turnId);
    expect(manager.agentState(conversation)).toEqual({ status: "idle" });
    snapshot.resolve("b".repeat(40));
    await expect(turn.result).resolves.toBe("completed");
    expect(manager.agentState(conversation)).toEqual({ status: "idle" });
    expect(session.abort).not.toHaveBeenCalled();
    expect(events.since(project.id).map((event) => event.type)).not.toContain("agent.cancelled");
    await manager.close();
  });

  it("closes a turn without an end when the snapshot that closes it does not come back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { session, entries, userMessage } = checkpointSession();
      session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
      const events = new RuntimeEventBus();
      const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => new Promise<string>(() => {}), changed: async () => ({ files: 1 }) } });
      const project = createProject();
      const conversation = createConversation(project);

      const turn = manager.prompt(project, conversation, "Build");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      expect(events.since(project.id).at(-1)?.type).toBe("agent.completed");
      const undo = vi.fn(async () => ({ previous: "c".repeat(40), changed: [], conflicts: [] }));
      const undoing = manager.undoCheckpoint(project, conversation, "checkpoint-1", undo);
      void undoing.catch(() => {});

      await vi.advanceTimersToNextTimerAsync();
      await expect(turn.result).resolves.toBe("completed");
      // What waited for the turn goes on, and finds a turn that has no end.
      await expect(undoing).rejects.toThrow("Checkpoint not found");
      expect(undo).not.toHaveBeenCalled();
      expect(entries).not.toContainEqual(expect.objectContaining({ customType: TURN_END_ENTRY }));
      expect(manager.isProjectBusy(project.id)).toBe(false);
      expect(warn).toHaveBeenCalledOnce();
      await manager.close();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("makes what is asked of a conversation wait while its turn is being closed, and does not call the project at work", async () => {
    const { session, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const events = new RuntimeEventBus();
    const snapshot = deferred<string>();
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => snapshot.promise, changed: async () => ({ files: 1 }) } });
    const project = createProject();
    const conversation = createConversation(project);
    const turn = manager.prompt(project, conversation, "Build");
    await vi.waitFor(() => expect(events.since(project.id).at(-1)?.type).toBe("agent.completed"));

    // The run is over, so the project is not at work, though nothing may change its files until the turn is closed.
    expect(manager.projectActivity()).toEqual([]);
    expect(manager.isProjectBusy(project.id)).toBe(true);
    const asked = {
      setModel: manager.setModel(project.id, conversation.summary.id, { provider: "test", id: "test" } as never, vi.fn()),
      setReasoningLevel: manager.setReasoningLevel(project.id, conversation.summary.id, "low", vi.fn()),
      compact: manager.compact(project, conversation),
    };
    const answered: string[] = [];
    for (const [name, answer] of Object.entries(asked)) void answer.then(() => answered.push(name), () => answered.push(name));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toEqual([]);

    snapshot.resolve("b".repeat(40));
    await turn.result;
    // Each is answered as it would be for a conversation that is idle, and none with "Wait for the agent to finish".
    await expect(asked.setModel).resolves.toBeUndefined();
    await expect(asked.setReasoningLevel).resolves.toBe("low");
    await (await asked.compact).result;
    expect(session.compact).toHaveBeenCalledOnce();
    await manager.close();
  });

  it("gives a turn its end however long the cleanup of its run took", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { session, entries, userMessage } = checkpointSession();
      session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
      const events = new RuntimeEventBus();
      const cleanup = deferred<void>();
      const snapshot = vi.fn(async () => "b".repeat(40));
      const manager = new AgentManager(events, { createSession: async () => session, onRunFinished: () => cleanup.promise, checkpoints: { snapshot, changed: async () => ({ files: 1 }) } });
      const project = createProject();

      const turn = manager.prompt(project, createConversation(project), "Build");
      await vi.waitFor(() => expect(events.since(project.id).at(-1)?.type).toBe("agent.completed"));
      // The bound is for the snapshot. A game window that is slow to close costs time, and not the changes of the turn.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(snapshot).not.toHaveBeenCalled();
      expect(manager.isProjectBusy(project.id)).toBe(true);

      cleanup.resolve();
      await expect(turn.result).resolves.toBe("completed");
      expect(entries.at(-1)).toMatchObject({ customType: TURN_END_ENTRY, data: { checkpoint: "checkpoint-1", commit: "b".repeat(40), files: 1 } });
      expect(manager.isProjectBusy(project.id)).toBe(false);
      await manager.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts nothing for what waited for a turn to be closed once the daemon is closing", async () => {
    const { session, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const events = new RuntimeEventBus();
    const snapshot = deferred<string>();
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => snapshot.promise, changed: async () => ({ files: 1 }) } });
    const project = createProject();
    const conversation = createConversation(project);
    void manager.prompt(project, conversation, "Build").result?.catch(() => {});
    await vi.waitFor(() => expect(events.since(project.id).at(-1)?.type).toBe("agent.completed"));

    const compacting = manager.compact(project, conversation);
    const model = manager.setModel(project.id, conversation.summary.id, { provider: "test", id: "test" } as never, vi.fn());
    void compacting.catch(() => {});
    void model.catch(() => {});
    const closing = manager.close();
    snapshot.resolve("b".repeat(40));

    await expect(compacting).rejects.toThrow("Agent manager is closing");
    await expect(model).rejects.toThrow("Agent manager is closing");
    await closing;
    expect(session.compact).not.toHaveBeenCalled();
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("writes an end that comes late to the conversation's file when its session has been let go", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const root = await mkdtemp(path.join(tmpdir(), "ohmygame-late-end-"));
      const workspacePath = path.join(root, "workspace");
      await mkdir(workspacePath);
      const stored = SessionManager.create(workspacePath, path.join(root, "session"));
      stored.appendMessage({ role: "user", content: [{ type: "text", text: "Earlier" }], timestamp: Date.now() });
      stored.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
        stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        api: "openai-responses",
        provider: "openai",
        model: "test",
        timestamp: Date.now(),
      });
      const project = { ...createProject(), workspacePath };
      const conversation = { ...createConversation(project), sessionPath: stored.getSessionFile()! };
      const { session, entries, userMessage } = checkpointSession();
      session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
      const events = new RuntimeEventBus();
      const slow = deferred<string>();
      const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => slow.promise, changed: async () => ({ files: 2 }) } });

      const turn = manager.prompt(project, conversation, "Build");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      await vi.advanceTimersToNextTimerAsync();
      await expect(turn.result).resolves.toBe("completed");
      // As a change of the settings does: the conversation's session is let go.
      manager.invalidateProjectSessions(project.id);
      expect(session.dispose).toHaveBeenCalledOnce();

      slow.resolve("b".repeat(40));
      const written = () => SessionManager.open(conversation.sessionPath, path.join(root, "session"), workspacePath).getBranch()
        .flatMap((entry) => entry.type === "custom" && entry.customType === TURN_END_ENTRY ? [entry.data] : []);
      await vi.waitFor(() => expect(written()).toEqual([{ version: 1, checkpoint: "checkpoint-1", commit: "b".repeat(40), files: 2 }]));
      expect(entries).not.toContainEqual(expect.objectContaining({ customType: TURN_END_ENTRY }));
      expect(events.since(project.id).filter((event) => event.type === "checkpoint.completed").map((event) => event.data)).toEqual([{ checkpointId: "checkpoint-1", files: 2 }]);
      expect(manager.turnEndsRecorded(project.id, conversation.summary.id)).toBe(1);

      // An end that comes back while the file is being archived is not written where the file was.
      const again = deferred<string>();
      const later = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: () => again.promise, changed: async () => ({ files: 1 }) } });
      const next = later.prompt(project, conversation, "Build more");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      await vi.advanceTimersToNextTimerAsync();
      await expect(next.result).resolves.toBe("completed");
      const moved = deferred<void>();
      const archiving = later.release(project.id, conversation.summary.id, () => moved.promise);
      await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledTimes(2));
      again.resolve("c".repeat(40));
      await new Promise((resolve) => setImmediate(resolve));
      expect(written()).toHaveLength(1);
      expect(later.turnEndsRecorded(project.id, conversation.summary.id)).toBe(0);
      moved.resolve();
      await archiving;
      await later.close();
      await manager.close();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("records the end of a turn when the snapshot that closes it comes back after the turn was closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { session, entries, userMessage } = checkpointSession();
      let sent = 0;
      session.prompt.mockImplementation(async () => userMessage(String(++sent), "a".repeat(40)));
      const events = new RuntimeEventBus();
      const slow = deferred<string>();
      const snapshot = vi.fn(async () => "c".repeat(40)).mockReturnValueOnce(slow.promise);
      const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot, changed: async () => ({ files: 2 }) } });
      const project = createProject();
      const conversation = createConversation(project);
      const ends = () => entries.filter((entry) => (entry as { customType?: string }).customType === TURN_END_ENTRY);

      const turn = manager.prompt(project, conversation, "Build");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      await vi.advanceTimersToNextTimerAsync();
      await expect(turn.result).resolves.toBe("completed");
      expect(ends()).toEqual([]);
      // The next turn starts and ends before the snapshot is there. The store would have made its checkpoint wait.
      await manager.prompt(project, conversation, "Next").result;
      expect(ends()).toEqual([expect.objectContaining({ data: { version: 1, checkpoint: "checkpoint-2", commit: "c".repeat(40), files: 2 } })]);

      // Whoever reads the conversation is told by this count that an end was written with no run under way.
      expect(manager.turnEndsRecorded(project.id, conversation.summary.id)).toBe(1);
      slow.resolve("b".repeat(40));
      await vi.waitFor(() => expect(ends()).toHaveLength(2));
      expect(manager.turnEndsRecorded(project.id, conversation.summary.id)).toBe(2);
      expect(ends()[1]).toMatchObject({ data: { version: 1, checkpoint: "checkpoint-1", commit: "b".repeat(40), files: 2 } });
      expect(events.since(project.id).filter((event) => event.type === "checkpoint.completed").map((event) => event.data)).toEqual([
        { checkpointId: "checkpoint-2", files: 2 },
        { checkpointId: "checkpoint-1", files: 2 },
      ]);
      // Each end is found by the checkpoint it names, wherever it stands among the entries.
      expect(conversationItems(entries as never, true).flatMap((item) => item.type === "userMessage" ? [[item.checkpointId, item.changes]] : [])).toEqual([
        ["checkpoint-1", { files: 2 }],
        ["checkpoint-2", { files: 2 }],
      ]);
      expect(turnRange(entries as never, "checkpoint-1")).toEqual({ before: "a".repeat(40), after: "b".repeat(40) });
      expect(warn).toHaveBeenCalledOnce();
      await manager.close();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("finds the checkpoint of a message when the end of an earlier turn was recorded after it", async () => {
    const { session, entries } = checkpointSession();
    entries.push(sessionMessage("user-0", { role: "user", content: "0", timestamp: 1 }));
    session.prompt.mockImplementation(async () => {
      const message = { role: "user", content: "1", timestamp: 1 };
      session.emit({ type: "message_start", message } as never);
      entries.push(sessionEntry("checkpoint-1", CHECKPOINT_ENTRY, { version: 1, commit: "a".repeat(40) }));
      // The snapshot that closed an earlier turn came back late, and its end is recorded just now.
      entries.push(sessionEntry("late-end", TURN_END_ENTRY, { version: 1, checkpoint: "checkpoint-0", commit: "a".repeat(40), files: 1 }));
      session.emit({ type: "message_end", message } as never);
      entries.push(sessionMessage("user-1", message));
    });
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot: async () => "b".repeat(40), changed: async () => ({ files: 1 }) } });
    const project = createProject();

    await manager.prompt(project, createConversation(project), "Build").result;
    expect(events.since(project.id).filter((event) => event.type === "checkpoint.created").map((event) => event.data)).toEqual([{ checkpointId: "checkpoint-1" }]);
    expect(entries.at(-1)).toMatchObject({ customType: TURN_END_ENTRY, data: { checkpoint: "checkpoint-1", commit: "b".repeat(40), files: 1 } });
    await manager.close();
  });

  it.each([true, false])("binds identical live responses to their own stored message IDs (persist first: %s)", async (persistFirst) => {
    const { session, entries } = checkpointSession();
    const events = new RuntimeEventBus();
    const manager = new AgentManager(events, { createSession: async () => session });
    session.prompt.mockImplementation(async () => {
      for (const id of ["one", "two"]) {
        const message = {role:"assistant",content:[{type:"text",text:"Done"}],stopReason:"stop",timestamp:1};
        session.emit({type:"message_start",message} as never);
        session.emit({type:"message_update",message,assistantMessageEvent:{type:"text_end",contentIndex:0,content:"Done",partial:message}} as never);
        if (persistFirst) entries.push(sessionMessage(id, message));
        session.emit({type:"message_end",message} as never);
        if (!persistFirst) entries.push(sessionMessage(id, message));
      }
    });
    const project = createProject(), conversation = createConversation(project);
    await manager.prompt(project, conversation, "Go").result;
    const points = events.since(project.id).flatMap((event) => event.type === "item.updated" && event.data.item.type === "agentMessage" && event.data.item.branchEntryId ? [event.data.item.branchEntryId] : []);
    expect(points).toEqual(["one", "two"]);
    await manager.close();
  });

  it("gives a message no checkpoint when the session's last entry was there before the message started", async () => {
    const { session, entries } = checkpointSession();
    // As after an edit of the last message: the conversation is back before it, where its checkpoint is the last entry.
    entries.push(sessionEntry("checkpoint-replaced", CHECKPOINT_ENTRY, { version: 1, commit: "a".repeat(40) }));
    const userMessage = (id: string, commit?: string) => {
      const message = { role: "user", content: id, timestamp: 1 };
      session.emit({ type: "message_start", message } as never);
      if (commit) entries.push(sessionEntry(`checkpoint-${id}`, CHECKPOINT_ENTRY, { version: 1, commit }));
      session.emit({ type: "message_end", message } as never);
      entries.push(sessionMessage(`user-${id}`, message));
    };
    // The snapshot for the edited message failed, so no entry was added for it.
    session.prompt.mockImplementationOnce(async () => userMessage("edited")).mockImplementationOnce(async () => userMessage("next", "b".repeat(40)));
    const events = new RuntimeEventBus();
    const snapshot = vi.fn(async () => "c".repeat(40));
    const manager = new AgentManager(events, { createSession: async () => session, checkpoints: { snapshot, changed: async () => ({ files: 3 }) } });
    const project = createProject();
    const conversation = createConversation(project);

    await manager.prompt(project, conversation, "Edited").result;
    expect(events.since(project.id).map((event) => event.type)).not.toContain("checkpoint.created");
    expect(entries).not.toContainEqual(expect.objectContaining({ customType: TURN_END_ENTRY }));
    expect(snapshot).not.toHaveBeenCalled();

    // An entry that was added while the message was taken in is its checkpoint.
    await manager.prompt(project, conversation, "Next").result;
    expect(events.since(project.id).filter((event) => event.type === "checkpoint.created").map((event) => event.data)).toEqual([{ checkpointId: "checkpoint-next" }]);
    expect(entries.at(-1)).toMatchObject({ customType: TURN_END_ENTRY, data: { checkpoint: "checkpoint-next", commit: "c".repeat(40), files: 3 } });
    await manager.close();
  });

  it("lets no turn start, and nothing else be put back, in a project whose files are being put back", async () => {
    const { session, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const others = new FakeSession();
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async (_project, conversation) => conversation.summary.id === "conversation-1" ? session : others,
      checkpoints: { snapshot: async () => "b".repeat(40), changed: async () => ({ files: 1 }) },
    });
    const project = createProject();
    const conversation = createConversation(project);
    const second = createConversation(project, "conversation-2");
    await manager.prompt(project, conversation, "Build").result;
    const refusal = "Wait until the project's files have been put back";

    for (const puttingBack of ["undo", "restore", "put-back"] as const) {
      const files = deferred<string>();
      const work = vi.fn(() => files.promise);
      const under = puttingBack === "undo"
        ? manager.undoCheckpoint(project, conversation, "checkpoint-1", async () => ({ previous: await work(), changed: ["notes.txt"], conflicts: [] }))
        : puttingBack === "restore" ? manager.restoreCheckpoint(project, conversation, "checkpoint-1", work)
        : manager.restoreUnfinished(project, async () => { await work(); });
      await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
      expect(manager.isProjectBusy(project.id)).toBe(true);

      // A turn of any conversation would write the files that are being put back, however it is started.
      expect(() => manager.prompt(project, conversation, "Next")).toThrow(refusal);
      expect(() => manager.prompt(project, second, "Elsewhere")).toThrow(refusal);
      await expect(manager.reviseLast(project, second, "Edited", async (reference) => reference)).rejects.toThrow(refusal);
      expect(() => manager.prompt(project, second, "Plan", [], [], "planning")).toThrow(refusal);
      const again = vi.fn(async () => "d".repeat(40));
      await expect(manager.undoCheckpoint(project, conversation, "checkpoint-1", async () => ({ previous: await again(), changed: [], conflicts: [] }))).rejects.toThrow(refusal);
      await expect(manager.restoreCheckpoint(project, conversation, "checkpoint-1", again)).rejects.toThrow(refusal);
      await expect(manager.restoreUnfinished(project, async () => { await again(); })).rejects.toThrow(refusal);
      expect(again).not.toHaveBeenCalled();

      files.resolve("c".repeat(40));
      await under;
      expect(manager.isProjectBusy(project.id)).toBe(false);
    }
    expect(others.prompt).not.toHaveBeenCalled();
    await manager.prompt(project, second, "Elsewhere").result;
    expect(others.prompt).toHaveBeenCalledExactlyOnceWith("Elsewhere");
    await manager.close();
  });

  it("holds a turn the agent began by itself while the project could not start one", async () => {
    const session = new AgentTurnSession();
    const others = new FakeSession();
    const otherPrompt = deferred<void>();
    others.prompt.mockImplementation(() => otherPrompt.promise);
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async (_project, conversation) => conversation.summary.id === "conversation-1" ? session : others,
      checkpoints: { snapshot: async () => "b".repeat(40), changed: async () => ({ files: 0 }) },
    });
    const project = createProject();
    const conversation = createConversation(project);
    const second = createConversation(project, "conversation-2");
    await manager.prompt(project, conversation, "Build").result;

    // While the project's files are put back, it waits; then it starts.
    const files = deferred<void>();
    const puttingBack = manager.restoreUnfinished(project, () => files.promise);
    await vi.waitFor(() => expect(manager.isProjectBusy(project.id)).toBe(true));
    const first = session.offer();
    expect(session.started).toBe(0);
    expect(manager.activeTurnId(project.id, conversation.summary.id)).toBeUndefined();
    files.resolve();
    await puttingBack;
    expect(session.started).toBe(1);
    expect(manager.activeTurnId(project.id, conversation.summary.id)).toBeDefined();
    first.resolve();
    await vi.waitFor(() => expect(manager.activeTurnId(project.id, conversation.summary.id)).toBeUndefined());

    // With checkpoints, it waits for another conversation's turn too.
    const elsewhere = manager.prompt(project, second, "Elsewhere").result;
    await vi.waitFor(() => expect(others.prompt).toHaveBeenCalledOnce());
    const next = session.offer();
    expect(session.started).toBe(1);
    otherPrompt.resolve();
    await elsewhere;
    expect(session.started).toBe(2);
    expect(manager.activeTurnId(project.id, conversation.summary.id)).toBeDefined();
    next.resolve();
    await vi.waitFor(() => expect(manager.isProjectBusy(project.id)).toBe(false));
    await manager.close();
  });

  it("puts nothing back in a project a conversation is working in", async () => {
    const { session, userMessage } = checkpointSession();
    session.prompt.mockImplementation(async () => userMessage("1", "a".repeat(40)));
    const working = deferred<void>();
    const other = new FakeSession();
    other.prompt.mockImplementation(() => working.promise);
    const manager = new AgentManager(new RuntimeEventBus(), {
      createSession: async (_project, conversation) => conversation.summary.id === "conversation-1" ? session : other,
      checkpoints: { snapshot: async () => "b".repeat(40), changed: async () => ({ files: 1 }) },
    });
    const project = createProject();
    const conversation = createConversation(project);
    await manager.prompt(project, conversation, "Build").result;

    // Another conversation of the project is changing the same workspace.
    const run = manager.prompt(project, createConversation(project, "conversation-2"), "Work").result;
    const files = vi.fn(async () => "c".repeat(40));
    await expect(manager.undoCheckpoint(project, conversation, "checkpoint-1", async () => ({ previous: await files(), changed: [], conflicts: [] })))
      .rejects.toThrow("Wait for the agent to finish before undoing");
    await expect(manager.restoreCheckpoint(project, conversation, "checkpoint-1", files)).rejects.toThrow("Wait for the agent to finish before restoring");
    await expect(manager.restoreUnfinished(project, async () => { await files(); })).rejects.toThrow("Wait for the agent to finish before restoring");
    expect(files).not.toHaveBeenCalled();
    working.resolve();
    await run;

    // Of two undos that are asked for at once, one reaches the files.
    const [first, second] = await Promise.allSettled([1, 2].map(() => manager.undoCheckpoint(project, conversation, "checkpoint-1", async () => ({ previous: await files(), changed: [], conflicts: [] }))));
    expect(first).toMatchObject({ status: "fulfilled" });
    expect(second).toMatchObject({ status: "rejected", reason: new Error("Wait until the project's files have been put back") });
    expect(files).toHaveBeenCalledOnce();
    await manager.close();
  });
});

class FakeSession implements CodingSession {
  messages: unknown[] = [];
  thinkingLevel: AgentReasoningLevel = "medium";
  prompt = vi.fn<CodingSession["prompt"]>(async () => {});
  followUp = vi.fn<NonNullable<CodingSession["followUp"]>>(async () => {});
  steer = vi.fn<NonNullable<CodingSession["steer"]>>(async () => {});
  clearQueue = vi.fn<NonNullable<CodingSession["clearQueue"]>>(() => ({ steering: [], followUp: [] }));
  navigateTree = vi.fn<NonNullable<CodingSession["navigateTree"]>>(async () => ({ cancelled: false }));
  compact = vi.fn<NonNullable<CodingSession["compact"]>>(async () => {});
  abortCompaction = vi.fn<NonNullable<CodingSession["abortCompaction"]>>();
  getContextUsage = vi.fn<NonNullable<CodingSession["getContextUsage"]>>(() => undefined);
  getSkills = vi.fn<NonNullable<CodingSession["getSkills"]>>(() => []);
  abort = vi.fn<() => Promise<void>>(async () => {});
  dispose = vi.fn<() => void>();
  setModel = vi.fn<NonNullable<CodingSession["setModel"]>>(async () => {});
  setThinkingLevel = vi.fn<NonNullable<CodingSession["setThinkingLevel"]>>((level) => { this.thinkingLevel = level; });
  setActiveToolsByName = vi.fn<(toolNames: string[]) => void>();
  appendCustomEntry = vi.fn((customType: string, data: unknown) => {
    this.#entries.push({ type: "custom", customType, data });
    return `entry-${this.#entries.length}`;
  });
  sessionManager = {
    branch: vi.fn(),
    appendModelChange: vi.fn(() => ""),
    appendThinkingLevelChange: vi.fn(() => ""),
    buildSessionContext: vi.fn(() => ({ messages: [], thinkingLevel: "off", model: null })),
    appendCustomEntry: this.appendCustomEntry,
    getBranch: () => this.#entries as never,
  };
  #entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
  #listener?: (event: AgentSessionEvent) => void;

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.#listener = listener;
    return () => { this.#listener = undefined; };
  }

  emit(event: AgentSessionEvent): void {
    this.#listener?.(event);
  }
}

/** A session whose agent begins turns by itself, as Codex does when its background work ends. */
class AgentTurnSession extends FakeSession {
  started = 0;
  #schedule?: (start: () => boolean) => void;

  onAgentTurnReady(schedule: (start: () => boolean) => void): void {
    this.#schedule = schedule;
  }

  /** Offers a turn the agent began; resolving the result ends it. */
  offer(): ReturnType<typeof deferred<void>> {
    const turn = deferred<void>();
    this.#schedule?.(() => {
      this.started++;
      this.emit({ type: "agent_turn_start", done: turn.promise } as never);
      return true;
    });
    return turn;
  }
}

/**
 * A session whose entries have ids, as Pi's do, and that takes user messages
 * the way Pi does: the checkpoint entry is there when the message ends, and
 * the message is stored afterwards.
 */
function checkpointSession() {
  const session = new FakeSession();
  const entries: object[] = [];
  session.sessionManager = {
    branch: vi.fn(),
    appendModelChange: vi.fn(() => ""),
    appendThinkingLevelChange: vi.fn(() => ""),
    buildSessionContext: vi.fn(() => ({ messages: [], thinkingLevel: "off", model: null })),
    appendCustomEntry: vi.fn((customType: string, data: unknown) => {
      entries.push(sessionEntry(`entry-${entries.length + 1}`, customType, data as object));
      return `entry-${entries.length}`;
    }),
    getBranch: () => entries as never,
  };
  const userMessage = (id: string, commit?: string) => {
    if (commit) entries.push(sessionEntry(`checkpoint-${id}`, CHECKPOINT_ENTRY, { version: 1, commit }));
    session.emit({ type: "message_end", message: { role: "user", content: id, timestamp: 1 } } as never);
    entries.push(sessionMessage(`user-${id}`, { role: "user", content: id, timestamp: 1 }));
  };
  return { session, entries, userMessage };
}

function createProject(): ProjectState {
  return {
    id: "project-1",
    name: "Project",
    type: "web-game",
    updatedAt: new Date(0).toISOString(),
    workspacePath: "/tmp/project-1",
    preview: { status: "waiting" },
  };
}

function createConversation(project: ProjectState, id = "conversation-1"): StoredConversation {
  return {
    sessionPath: `/tmp/${id}.jsonl`,
    summary: {
      id,
      projectId: project.id,
      title: "Conversation",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      messageCount: 0,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function sessionMessage(id: string, message: object): object {
  return { type: "message", id, parentId: null, timestamp: new Date(0).toISOString(), message };
}

function sessionEntry(id: string, customType: string, data: object): object {
  return { type: "custom", id, parentId: null, timestamp: new Date(0).toISOString(), customType, data };
}

function messageUpdate(assistantMessageEvent: object): AgentSessionEvent {
  return {
    type: "message_update",
    message: assistantPartial([]),
    assistantMessageEvent,
  } as AgentSessionEvent;
}

function assistantPartial(content: object[]) {
  return {
    role: "assistant" as const,
    content,
    stopReason: "stop" as const,
  };
}

function textBlock(text: string, phase: "commentary" | "final_answer"): object {
  return {
    type: "text",
    text,
    textSignature: JSON.stringify({ v: 1, id: `${phase}-id`, phase }),
  };
}
