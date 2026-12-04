import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { ThreadItem } from "../src/shared/contracts.js";
import { createPiSession } from "../src/daemon/agent.js";
import { codingAgentHandoff, createHistoryTool } from "../src/daemon/agent-runtimes/history.js";
import { coalesceHandoffUsers, handoffCharacterBudget, historicalText, NATIVE_API, replayNativeMessages, replyReferenceKey } from "../src/daemon/agent-runtimes/replay.js";

const native = (content: unknown[]) => ({
  role: "assistant", api: NATIVE_API, provider: "codex-cli", content, timestamp: 2,
});
const text = (text: string) => ({ type: "text" as const, text });
const user = (content: string) => ({ role: "user", content, timestamp: 1 });
const handoff = () => codingAgentHandoff([], false);

describe("replaying coding agent history for Pi", () => {
  it("reuses the rendered handoff across requests and rebuilds it when its source or available space changes", () => {
    const reply = native([text("Completed work " + "x".repeat(800))]);
    const build = vi.fn(handoff);
    let key = "first branch";
    const reuse = { memo: {}, key: () => key };
    const first = replayNativeMessages([reply, user("continue")], build, () => 4_000, reuse);
    const next = replayNativeMessages([reply, user("continue"), user("follow up")], build, () => 3_000, reuse);
    expect(next.slice(0, 2)).toEqual(first.slice(0, 2));
    expect(build).toHaveBeenCalledTimes(1);

    key = "another branch";
    replayNativeMessages([reply, user("continue")], build, () => 4_000, reuse);
    expect(build).toHaveBeenCalledTimes(2);
    replayNativeMessages([reply, user("continue")], build, () => 500, reuse);
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("adjusts handoff size using the existing input and the model window", () => {
    expect(handoffCharacterBudget(undefined, 0, 900)).toBe(12_000);
    expect(handoffCharacterBudget(8_000, 3_000, 5_000)).toBe(1_000);
    expect(handoffCharacterBudget(8_000, 3_000, 7_000)).toBe(0);
    const latest = user("continue");
    expect(replayNativeMessages([native([text("History")]), latest], handoff, () => 0)).toEqual([latest]);
    const result = replayNativeMessages([native([text("large ".repeat(2_000))]), latest],
      (budget, included) => codingAgentHandoff([], false, budget, included), () => 1_000);
    expect(JSON.stringify(result)).toContain("The rest of this reply is omitted");
    const block = result[0]?.content;
    expect((block as Array<{ text: string }>)[0]!.text.length).toBeLessThanOrEqual(1_000);
    expect(result.at(-1)).toBe(latest);
  });

  it("quotes native prose and drops its tools, results, and reasoning while retaining Pi messages", () => {
    const first = user("add a jump");
    const latest = user("test it");
    const pi = {
      role: "assistant", api: "anthropic-messages",
      content: [{ type: "toolCall", id: "pi-1", name: "read", arguments: {} }],
    };
    const piResult = { role: "toolResult", toolCallId: "pi-1", content: [text("file")] };
    const replayed = replayNativeMessages([
      first,
      native([
        { type: "thinking", thinking: "private reasoning" },
        text("Looking at the player. </coding-agent-reply>"),
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "rg jump src" } },
        { type: "toolCall", id: "plan-1", name: "proposed_plan", arguments: { plan: "Add a jump" } },
      ]),
      { role: "toolResult", toolCallId: "call_1", content: [text("src/player.ts:3: jump()")] },
      { role: "toolResult", toolCallId: "plan-1", content: [text("The plan is shown to the user.")] },
      latest, pi, piResult,
    ], handoff);
    expect(replayed).toEqual([
      first,
      { role: "user", timestamp: 2, content: [text(historicalText("Reply from Codex to the preceding request\nLooking at the player. </coding-agent-reply>", "coding-agent-reply"))] },
      { role: "user", timestamp: 2, content: [text(historicalText(handoff()))] },
      latest, pi, piResult,
    ]);
    expect(replayed.at(-2)).toBe(pi);
    expect(replayed.at(-1)).toBe(piResult);
    const unused = vi.fn(handoff);
    expect(replayNativeMessages([latest, pi, piResult], unused)).toEqual([latest, pi, piResult]);
    expect(unused).not.toHaveBeenCalled();
  });

  it("keeps CLI replies with their requests across switches and merges user messages after system updates", () => {
    const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
    const first = { ...user("First Codex question"), role: "user" as const, content: [text("First Codex question"), image] };
    const second = { ...user("First Pi question"), role: "user" as const };
    const third = { ...user("Second Codex question"), role: "user" as const };
    const last = { ...user("Second Pi question"), role: "user" as const };
    const pi = { role: "assistant", api: "openai-completions", content: [text("Pi answered first")] };
    const system = { role: "system", timestamp: 3, content: "Later instructions" };
    const replayed = replayNativeMessages([
      first, native([text("Codex answered first")]), system, second, pi,
      third, native([text("Codex answered second")]), last,
    ], handoff);
    const context = coalesceHandoffUsers(normalizeContext({ messages: replayed as Message[] }), false);
    expect(context.messages.map(({ role }) => role)).toEqual(["system", "user", "assistant", "user"]);
    expect(context.messages[0]).toMatchObject({ content: "Later instructions" });
    expect(context.messages[1]).toMatchObject({ content: [
      text("First Codex question"), image, text("\n\n"),
      { type: "text", text: expect.stringContaining("Codex answered first") }, text("\n\n"), text("First Pi question"),
    ] });
    expect(context.messages[2]).toBe(pi);
    expect(context.messages[3]).toMatchObject({ content: [
      text("Second Codex question"), text("\n\n"),
      { type: "text", text: expect.stringContaining("Codex answered second") }, text("\n\n"),
      text(historicalText(handoff())), text("\n\n"), text("Second Pi question"),
    ] });
  });

  it("keeps the newest replies that fit and truncates an oversized latest one, without budgeting the user's messages", () => {
    const users = Array.from({ length: 20 }, (_, index) => user(`Request ${index}`));
    const turns = users.map((_user, index) => native([text(`Reply ${index}.`)]));
    const latest = user("latest");
    const replayed = replayNativeMessages([
      ...users.flatMap((item, index) => [item, turns[index]!, ...index === 15 ? [native([text("oversized ".repeat(1_000))])] : []]),
      latest,
    ], handoff);
    expect(replayed.filter(({ content }) => typeof content === "string")).toEqual([...users, latest]);
    const context = replayed.filter(({ content }) => Array.isArray(content));
    expect(context).toHaveLength(13);
    expect(JSON.stringify(context)).not.toContain("Reply 7.");
    expect(JSON.stringify(context)).toContain("Reply 8.");
    expect(JSON.stringify(context)).toContain("Reply 19.");
    expect(JSON.stringify(context)).not.toContain("oversized");
    expect(replayed.at(-1)).toBe(latest);
    expect(turns[0]).toMatchObject({ role: "assistant", api: NATIVE_API, content: [text("Reply 0.")] });

    const summary = replayNativeMessages([
      users[0]!, turns[0]!, native([text(`Summary start. ${"detail ".repeat(2_000)}Summary end.`)]), latest,
    ], handoff);
    const kept = summary.flatMap(({ content }) => Array.isArray(content) ? content.map((part) => (part as { text: string }).text) : []);
    expect(kept).toHaveLength(2);
    expect(kept[0]!.length).toBeLessThanOrEqual(12_000);
    expect(kept[0]).toContain("Reply from Codex to the preceding request\nSummary start. detail");
    expect(kept[0]).toContain("use recall_history to read it.]\n</coding-agent-reply>");
    expect(kept[0]).not.toContain("Summary end.");
    expect(JSON.stringify(summary)).not.toContain("Reply 0.");
  });

  it("uses the shared character budget across complete replies", () => {
    const replayed = replayNativeMessages(Array.from({ length: 4 }, (_, index) =>
      native([text(`Reply ${index}. ${"x".repeat(2_900)}`)]),
    ), handoff);
    expect(replayed).toHaveLength(3);
    expect(JSON.stringify(replayed)).not.toContain("Reply 1.");
    expect(JSON.stringify(replayed)).toContain("Reply 2.");
    expect(JSON.stringify(replayed)).toContain("Reply 3.");
  });
});

const item = (id: string, content: string, type: "userMessage" | "agentMessage" = "userMessage"): ThreadItem =>
  type === "userMessage" ? { id, turnId: id, type, text: content }
    : { id, turnId: id, type, text: content, status: "completed" };

describe("handoff and branch history", () => {
  it("does not index individually replayed blocks of a multi-block reply as omitted", () => {
    const items: ThreadItem[] = [
      item("first", "Original request"),
      { ...item("older", "Work finished.", "agentMessage"), timestamp: 1 },
      item("latest", "Continue the next part"),
      { ...item("first-block", "Plan followed.", "agentMessage"), timestamp: 2 },
      { ...item("second-block", "Work finished.", "agentMessage"), timestamp: 2 },
    ];
    const replayed = replayNativeMessages([user("Continue the next part"), native([
      text("Plan followed."), text("Work finished."),
    ])], (budget, included) => codingAgentHandoff(items, false, budget, included));
    const wire = JSON.stringify(replayed);
    expect(wire).toContain("[older]");
    expect(wire).not.toMatch(/\[first-block\]|\[second-block\]/);
  });

  it("preserves the original request when needed, the latest plan, and explicit choices outside the recent window", () => {
    const question = (id: string, label: string, autoAnswered = false): ThreadItem => ({
      id, turnId: "start", type: "userInputRequest", requestId: id, status: "completed", autoAnswered,
      questions: [{ id: "size", prompt: "Which size?", options: [], allowOther: true }],
      answers: [{ questionId: "size", value: label, label, custom: true }],
    });
    const history: ThreadItem[] = [
      item("start", "Use the established constraints."),
      { id: "old-plan", turnId: "start", type: "proposedPlan", markdown: "Use the old layout." },
      question("original-choice", "Small"),
      question("new-choice", "Large"),
      question("automatic", "Medium", true),
      { id: "next-plan", turnId: "start", type: "proposedPlan", markdown: "Follow the new layout." },
      { id: "edit", turnId: "start", type: "dynamicToolCall", tool: "edit", toolCallId: "edit",
        arguments: { path: "src/game.ts" }, status: "completed", output: "Tool log should stay in history." },
      { id: "failed", turnId: "start", type: "dynamicToolCall", tool: "bash", toolCallId: "failed", status: "failed" },
    ];
    const summary = codingAgentHandoff(history, true);
    expect(summary).toContain("Original request [start]: Use the established constraints.");
    expect(summary).toContain("Follow the new layout.");
    expect(summary).toContain("check newer user messages for approval");
    expect(summary).toContain("User choice [new-choice]: Which size? — Large");
    expect(summary).toContain("src/game.ts [edit]");
    expect(summary).toContain("bash [failed]");
    expect(summary).not.toMatch(/old layout|Small|Medium|Tool log/);
    expect(codingAgentHandoff(history, false)).not.toContain("Original request");
    expect(codingAgentHandoff([...history, item("next", "Carry on.")], false)).not.toContain("bash [failed]");
    expect(codingAgentHandoff([item("long-start", "a".repeat(5_000)), ...history.slice(1)], true))
      .toContain(`Original request [long-start]: ${"a".repeat(1_800)}…\n[Truncated. Use recall_history with this ID`);
  });

  it("includes recorded check outcomes and an ID to recover a skipped reply", () => {
    const history: ThreadItem[] = [
      item("decision", "Revise the save-slot format."),
      { id: "revised", turnId: "decision", type: "agentMessage", text: "Use the private marker.", status: "completed" },
      { id: "typecheck", turnId: "decision", type: "dynamicToolCall", toolCallId: "check", tool: "bash",
        status: "completed", exitCode: 0, arguments: { command: "bun run typecheck" }, output: "unbounded output".repeat(100) },
      { id: "build", turnId: "decision", type: "dynamicToolCall", toolCallId: "build", tool: "bash",
        status: "failed", exitCode: 1, arguments: { command: "bun run build:renderer" } },
      { id: "custom", turnId: "decision", type: "dynamicToolCall", toolCallId: "custom", tool: "bash",
        status: "completed", arguments: { command: "node scripts/verify-layout.mjs" }, output: "4 layouts passed\ntoken=never-share-this" },
    ];
    const handoff = codingAgentHandoff(history, false);
    expect(handoff).toMatch(/Historical command \[typecheck\].*typecheck: completed, exit code 0.*Output omitted/);
    expect(handoff).toMatch(/Historical command \[build\].*build:renderer: failed, exit code 1/);
    expect(handoff).toMatch(/Historical command \[custom\].*verify-layout.*exit code unknown.*4 layouts passed/);
    expect(handoff).toContain("[revised] Earlier reply — Turn 1 — Revise the save-slot format.");
    const small = codingAgentHandoff(history, false, 470);
    expect(historicalText(small).length).toBeLessThanOrEqual(470);
    expect(small).toContain("recall_history({list:true})");
    expect(handoff).not.toMatch(/bun run|unbounded output|private marker|never-share-this/);
    const commandHistory = [
      ...history,
      ...Array.from({ length: 6 }, (_, index): ThreadItem => ({
        id: `other-${index}`, turnId: "decision", type: "dynamicToolCall", toolCallId: `other-${index}`, tool: "bash",
        status: "completed", arguments: { command: `node scripts/other-${index}.mjs` },
      })),
    ];
    const omitted = codingAgentHandoff(commandHistory, false).split("Omitted earlier records")[1];
    expect(omitted).toContain('[custom] Command "node scripts/verify-layout.mjs"');
    expect(codingAgentHandoff(history, false, 4_000, new Set([replyReferenceKey(undefined, "Use the private marker.")]))).not.toContain("[revised]");
  });

  it("finds matches newest first, pages intact text, and reads only an eligible item on the current branch", async () => {
    const long = `${"x".repeat(2_999)}🙂needle`;
    let branch: ThreadItem[] = [
      ...Array.from({ length: 6 }, (_, index) => item(`match-${index}`, "A needle in the conversation")),
      item("long", long, "agentMessage"),
      { id: "private", turnId: "long", type: "reasoning", text: "needle", status: "completed" },
      { id: "recall", turnId: "long", type: "dynamicToolCall", tool: "recall_history", toolCallId: "recall",
        status: "completed", output: "needle" },
    ];
    const tool = createHistoryTool(() => branch);
    const run = async (input: Parameters<typeof tool.execute>[1]) => {
      const { content } = await tool.execute("test", input, undefined, undefined, {} as never);
      const output = content[0];
      if (!output || output.type !== "text") throw new Error("Missing history text");
      return JSON.parse(output.text.split("\n")[1]!);
    };
    const found = await run({ query: "NEEDLE" });
    expect(found.matches.map((match: { id: string }) => match.id)).toEqual(["long", "match-5", "match-4", "match-3", "match-2"]);
    expect((await run({ query: "needle", beforeId: found.nextBeforeId })).matches).toHaveLength(2);
    const activity = await run({ list: true });
    expect(activity.matches.map((match: { id: string }) => match.id)).toEqual(["long", "match-5", "match-4", "match-3", "match-2"]);
    expect((await run({ list: true, beforeId: activity.nextBeforeId })).matches).toHaveLength(2);
    expect((await run({ list: true, turn: 3 })).matches).toMatchObject([{ id: "match-2", turn: 3 }]);
    const first = await run({ id: "long" });
    const second = await run({ id: "long", offset: first.nextOffset });
    expect(first.text + second.text).toBe(long);
    expect(first.totalChars).toBe(long.length);
    expect(first.nextOffset).toBe(2_999);
    expect(second.nextOffset).toBeNull();
    await expect(run({ id: "private" })).rejects.toThrow("not available");
    branch = branch.filter((entry) => entry.id !== "long");
    await expect(run({ id: "long" })).rejects.toThrow("not available");
  });

  it.each(["early plan", "revised decision", "custom command log"])("carries an %s into real Pi tool execution", async (scenario) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-replay-"));
    const manager = SessionManager.inMemory(directory);
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const appendNative = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") =>
      manager.appendMessage({ ...native(content), model: "gpt-6.1-sol", usage, stopReason } as unknown as AssistantMessage);
    const marker = "latest-agreed-marker";
    const early = scenario === "early plan";
    const fromLog = scenario === "custom command log";
    let oldCheckId: string | undefined;
    let firstKept: string | undefined;
    manager.appendMessage({ ...user("Agree on a plan before doing the scene reviews."), role: "user" });
    if (early) {
      appendNative([{ type: "toolCall", id: "plan", name: "proposed_plan",
        arguments: { plan: `Write ${marker} into proof.txt.` } }], "toolUse");
      manager.appendMessage({ role: "toolResult", toolCallId: "plan", toolName: "proposed_plan",
        content: [text("Plan delivered.")], isError: false, timestamp: 2 });
      manager.appendMessage({ ...user("Approved. Do the scene reviews first."), role: "user" });
    } else if (fromLog) {
      const record = appendNative([{ type: "toolCall", id: "verify", name: "bash",
        arguments: { command: "node scripts/verify-save.mjs" } }], "toolUse");
      firstKept = record;
      oldCheckId = `${record}:tool:verify`;
      manager.appendMessage({ role: "toolResult", toolCallId: "verify", toolName: "bash", isError: false, timestamp: 2,
        details: { exitCode: 0 }, content: [text(`${"x".repeat(6_500)}\nResult: ${marker}\n${"y".repeat(6_500)}`)] });
    } else {
      appendNative([text("Initial save-slot-format: old-marker")]);
      manager.appendMessage({ ...user("Replace the save-slot-format choice before continuing."), role: "user" });
      appendNative([text(`Revised save-slot-format: ${marker}`)]);
      const edited = appendNative([text("Retired save-slot-format: must stay hidden")]);
      manager.appendContextEdit(edited, null);
    }
    for (let index = 0; index < 13; index++) appendNative([text(`Scene ${index} reviewed.`)]);
    appendNative([{ type: "toolCall", id: "cli-bash", name: "bash", arguments: { command: "old command" } }], "toolUse");
    manager.appendMessage({ role: "toolResult", toolCallId: "cli-bash", toolName: "bash",
      content: [text("native tool output to omit ".repeat(20))], isError: false, timestamp: 2 });
    if (firstKept) manager.appendCompaction("Earlier turns were summarized.", firstKept, 1_500);

    try {
      const runtime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
      await runtime.setRuntimeApiKey("anthropic", "fixture");
      const model = runtime.getModels("anthropic")[0]!;
      const received: Array<Parameters<typeof runtime.streamSimple>[1]["messages"]> = [];
      runtime.streamSimple = (_model, context) => {
        const call = received.length;
        received.push(context.messages.slice());
        const content: AssistantMessage["content"] = !early && call === 0
          ? [{ type: "toolCall", id: "search", name: "recall_history", arguments: fromLog ? { id: oldCheckId!, offset: 6_000 } : { query: "save-slot-format" } }]
          : call === (early ? 0 : 1)
            ? [{ type: "toolCall", id: "write", name: "write", arguments: { path: "proof.txt", content: marker } }]
            : [{ type: "text", text: "Written." }];
        const response: AssistantMessage = {
          role: "assistant", api: "anthropic-messages", provider: "anthropic", model: model.id,
          content, timestamp: Date.now(), usage, stopReason: content[0]?.type === "toolCall" ? "toolUse" : "stop",
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: response.stopReason as "toolUse" | "stop", message: response });
        return stream;
      };
      const session = await createPiSession({ workspacePath: directory, type: "web-game" }, manager, [], runtime, model, directory);
      try {
        expect(session.getAllTools?.().some((tool) => tool.name === "recall_history")).toBe(true);
        session.setActiveToolsByName?.(["read", "write", "recall_history"]);
        await session.prompt(early ? "Execute the approved plan." : "Continue with what we agreed.");
        expect(received).toHaveLength(early ? 2 : 3);
        const first = JSON.stringify(received[0]);
        expect(first).toContain("look it up before acting");
        // Compaction can remove the first user message from Pi's input.
        if (fromLog) expect(first).toContain("Original request");
        else expect(first).not.toContain("Original request");
        expect(JSON.stringify(received)).not.toContain("must stay hidden");
        expect(first).not.toContain("native tool output to omit");
        if (early) {
          expect(first).toContain(marker);
        } else if (fromLog) {
          expect(first).not.toContain(marker);
          expect(first).toMatch(/Historical command.*verify-save.*Output omitted/s);
          expect(JSON.stringify(received[1])).toContain(`Result: ${marker}`);
        } else {
          expect(first).not.toContain(marker);
          expect(first).toMatch(/Omitted earlier records.*Replace the save-slot-format/s);
          const search = received[1]?.find((message) => message.role === "toolResult" && message.toolCallId === "search");
          const result = search?.role === "toolResult" ? search.content.find((block) => block.type === "text") : undefined;
          expect(JSON.parse(result?.text.split("\n")[1] ?? "{}")).toMatchObject({
            matches: [
              { excerpt: `Revised save-slot-format: ${marker}` },
              { excerpt: "Replace the save-slot-format choice before continuing." },
              { excerpt: "Initial save-slot-format: old-marker" },
            ],
          });
        }
        expect(await readFile(path.join(directory, "proof.txt"), "utf8")).toBe(marker);
      } finally {
        session.dispose();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
