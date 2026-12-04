import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { latestNativeSession } from "../src/daemon/agent-runtimes/native-session.js";
import { foldUsageReport, turnFiguresAt, type TurnFigures } from "../src/daemon/agent-runtimes/codex.js";
import { ConversationImageStore } from "../src/daemon/conversation-images.js";
import { carrySettings } from "../src/daemon/agent.js";
import { ConversationManager, defaultConversationTitle, keepCodexOnAppServer, usesCodexAcp } from "../src/daemon/conversations.js";
import type { ProjectState } from "../src/shared/contracts.js";

describe("ConversationManager", () => {
  it("creates and reopens a pending Pi session", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();

    const created = await conversations.create(project);
    const reopened = await conversations.get(project, created.summary.id);

    expect(reopened).toEqual(created);
    const manager = conversations.open(project, created);
    expect(usesCodexAcp(manager)).toBe(true);
    expect(usesCodexAcp(SessionManager.inMemory(project.workspacePath))).toBe(false);
    const older = SessionManager.inMemory(project.workspacePath);
    older.appendCustomEntry("ohmygame-codex-transport", { version: 1, transport: "acp" });
    keepCodexOnAppServer(older);
    expect(usesCodexAcp(older)).toBe(false);
    expect(await conversations.list(project)).toEqual([created.summary]);
    expect(created.summary).toMatchObject({
      projectId: project.id,
      title: "New conversation",
      messageCount: 0,
    });
  });

  it("discovers existing Pi sessions and derives a title from the first prompt", async () => {
    const project = await createProject();
    const session = SessionManager.create(project.workspacePath, sessionDirectory(project));
    session.appendMessage({ role: "user", content: "Build a tiny platform game", timestamp: Date.now() } as never);
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Done" }],
      stopReason: "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    } as never);

    const items = await new ConversationManager().list(project);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: session.getSessionId(),
      title: "Build a tiny platform game",
      messageCount: 2,
    });
  });

  it("stores a renamed title in Pi session metadata", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const created = await conversations.create(project);

    const renamed = await conversations.rename(project, created.summary.id, "  New   title  ");

    expect(renamed?.title).toBe("New title");
    expect((await conversations.get(project, created.summary.id))?.summary.title).toBe("New title");
  });

  it("keeps a first prompt title for a pending session", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const created = await conversations.create(project);

    conversations.setInitialTitle(project, created.summary.id, "  Build   a game  ");

    expect((await conversations.get(project, created.summary.id))?.summary.title).toBe("Build a game");
    expect(conversations.open(project, created).getSessionName()).toBe("Build a game");
  });

  it("does not replace a manually renamed pending title", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const created = await conversations.create(project);
    await conversations.rename(project, created.summary.id, "New conversation");

    conversations.setInitialTitle(project, created.summary.id, "Build a game");

    expect((await conversations.get(project, created.summary.id))?.summary.title).toBe("New conversation");
  });

  it("persists the title with the first completed Pi turn", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const created = await conversations.create(project);
    conversations.setInitialTitle(project, created.summary.id, "Build a platform game");
    appendCompletedTurn(conversations.open(project, created), "Build a platform game", "Done");

    const listed = await new ConversationManager().list(project);

    expect(listed[0]?.title).toBe("Build a platform game");
  });

  it("uses persisted Pi metadata after a pending session receives messages", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const created = await conversations.create(project);
    const session = conversations.open(project, created);
    appendCompletedTurn(session, "Hello", "Hi");

    const persisted = await conversations.get(project, created.summary.id);
    const renamed = await conversations.rename(project, created.summary.id, "Renamed");

    expect(persisted?.summary).toMatchObject({ title: "Hello", messageCount: 2 });
    expect(renamed).toMatchObject({ title: "Renamed", messageCount: 2 });
  });

  it("branches only through the selected response without changing the source or sharing native context", async () => {
    const project = await createProject();
    const conversations = new ConversationManager(new ConversationImageStore(path.join(path.dirname(project.workspacePath), "image-cache")));
    const created = await conversations.create(project, { provider: "claude-code-cli", id: "sonnet" });
    const session = conversations.open(project, created);
    session.appendCustomEntry("fixture-settings", { choice: "work" });
    // Plan state OhMyGame no longer keeps; a branch copies it like any other entry.
    session.appendCustomEntry("ohmygame-plan", { mode: "planning", plan: { steps: [{ step: "Explore movement", status: "in_progress" }] } });
    session.appendCustomEntry("ohmygame-native-session", { version: 2, runtime: "claude-code-cli", state: "ready", sessionId: "old-thread", profileId: "work" });
    appendCompletedTurn(session, "First question", "First answer", "aW1hZ2U=");
    const target = session.getBranch().at(-1)!.id;
    appendCompletedTurn(session, "Later question", "Later answer");
    await conversations.view(project, created); // UI projection strips inline image payloads.
    await conversations.rename(project, created.summary.id, "x".repeat(80));
    const source = (await conversations.get(project, created.summary.id))!;
    const before = await readFile(created.sessionPath, "utf8");
    const branched = await conversations.branch(project, source, target);
    expect(branched.summary.title).toHaveLength(80);
    expect(branched.summary.title.endsWith(" (branch)")).toBe(true);
    expect(branched.summary.id).not.toBe(created.summary.id);
    expect(branched.summary.messageCount).toBe(2);
    expect(branched.summary.updatedAt >= branched.summary.createdAt).toBe(true);
    expect(await readFile(created.sessionPath, "utf8")).toBe(before);
    expect(await conversations.model(project, branched)).toEqual({ provider: "claude-code-cli", id: "sonnet" });
    const branch = conversations.open(project, branched);
    expect(JSON.stringify(branch.getBranch())).toContain("aW1hZ2U=");
    expect(branch.getBranch().find((entry) => entry.type === "custom" && entry.customType === "fixture-settings")).toMatchObject({ data: { choice: "work" } });
    expect(branch.getHeader()?.parentSession).toBe(created.sessionPath);
    expect(branch.getBranch().filter((entry) => entry.type === "message")).toHaveLength(2);
    expect(JSON.stringify(branch.getBranch())).not.toContain("Later question");
    for (const runtime of ["claude-code-cli", "codex-cli", "opencode-cli"] as const) {
      expect(latestNativeSession(branch.getBranch(), runtime)).toBeUndefined();
    }
    appendCompletedTurn(branch, "Independent question", "Independent answer");
    expect(await readFile(created.sessionPath, "utf8")).toBe(before);
    expect((await conversations.list(project)).map((chat) => chat.id)).toContain(branched.summary.id);
  });

  it("rejects missing, user, unfinished and abandoned branch points", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const created = await conversations.create(project);
    const session = conversations.open(project, created);
    appendCompletedTurn(session, "First", "Answer");
    const user = session.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")!;
    const abandoned = session.getLeafId()!;
    for (const id of ["missing", user.id]) await expect(conversations.branch(project, created, id)).rejects.toThrow("completed agent response");
    session.branch(user.id);
    appendCompletedTurn(session, "Replacement", "New answer");
    await expect(conversations.branch(project, created, abandoned)).rejects.toThrow("completed agent response");
    const failed = session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Failed" }], stopReason: "error", timestamp: Date.now() } as never);
    await expect(conversations.branch(project, created, failed)).rejects.toThrow("completed agent response");
  });

  it("archives a conversation out of the list, restores it and deletes it from the archive", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const session = SessionManager.create(project.workspacePath, sessionDirectory(project));
    appendCompletedTurn(session, "Make a platformer", "Sure");
    const id = session.getSessionId();
    const empty = await conversations.create(project);

    expect(await conversations.archive(project, id)).toBe(true);
    // An empty conversation has no file to keep; archiving drops it.
    expect(await conversations.archive(project, empty.summary.id)).toBe(true);
    expect(await conversations.list(project)).toEqual([]);
    expect((await conversations.archived(project)).map((item) => item.id)).toEqual([id]);
    expect(await conversations.get(project, id)).toBeUndefined();

    expect((await conversations.unarchive(project, id))?.title).toBe("Make a platformer");
    expect((await conversations.list(project)).map((item) => item.id)).toEqual([id]);
    // Only an archived conversation can be deleted.
    expect(await conversations.deleteArchived(project, id)).toBe(false);
    await conversations.archive(project, id);
    expect(await conversations.deleteArchived(project, id)).toBe(true);
    expect(await conversations.archived(project)).toEqual([]);
    expect(await conversations.unarchive(project, id)).toBeUndefined();
  });

  it("renames a conversation archived at the same time either before the move or not at all", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const session = SessionManager.create(project.workspacePath, sessionDirectory(project));
    appendCompletedTurn(session, "Make a platformer", "Sure");
    const id = session.getSessionId();
    const [archived, renamed] = await Promise.all([conversations.archive(project, id), conversations.rename(project, id, "Renamed")]);
    expect(archived).toBe(true);
    expect(renamed).toBeUndefined();
    // Nothing was written back where the file used to be.
    expect((await readdir(sessionDirectory(project))).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
    expect((await conversations.archived(project))[0]?.title).toBe("Make a platformer");
  });

  it("returns undefined for an unknown session", async () => {
    const project = await createProject();
    await expect(new ConversationManager().get(project, "missing")).resolves.toBeUndefined();
  });

  it("retains independent runtime selections and defaults an unselected runtime to system", async () => {
    const project = await createProject(), conversations = new ConversationManager();
    const chat = await conversations.create(project);
    expect(await conversations.accountProfileId(project, chat, "claude-code-cli")).toBe("system");
    conversations.setAccountProfile(project, chat, "claude-code-cli", "work");
    conversations.setAccountProfile(project, chat, "codex-cli", "work");
    conversations.setAccountProfile(project, chat, "claude-code-cli", "personal");
    expect(await conversations.accountProfiles(project, chat)).toEqual({"claude-code-cli":"personal","codex-cli":"work"});
  });

  it("keeps the chosen account when editing a message leaves that choice on another branch", async () => {
    const project = await createProject(), conversations = new ConversationManager();
    const chat = await conversations.create(project);
    const session = conversations.open(project, chat);
    session.appendMessage({ role: "user", content: "Question", timestamp: Date.now() } as never);
    const edited = session.getLeafId()!;
    session.appendMessage({ role: "assistant", content: [{ type: "text", text: "You've hit your limit" }], stopReason: "stop", timestamp: Date.now() } as never);
    conversations.setAccountProfile(project, chat, "claude-code-cli", "work");
    conversations.setAccountProfile(project, chat, "claude-code-cli", "personal");
    session.branch(edited);
    session.appendCustomEntry("ohmygame-user-prompt", {});
    const reread = (await new ConversationManager().get(project, chat.summary.id))!;
    expect(await new ConversationManager().accountProfileId(project, reread, "claude-code-cli")).toBe("personal");
  });

  it("brings the last native reasoning level and fast mode along when moving back past them", async () => {
    const project = await createProject(), conversations = new ConversationManager();
    const chat = await conversations.create(project);
    const session = conversations.open(project, chat);
    const model = { provider: "codex-cli", id: "gpt-test" };
    session.appendMessage({ role: "user", content: "Question", timestamp: Date.now() } as never);
    const edited = session.getLeafId()!;
    conversations.setNativeReasoningLevel(project, chat, model, "low");
    conversations.setNativeReasoningLevel(project, chat, model, "xhigh");
    conversations.setNativeFastMode(project, chat, model, true);
    const left = session.getBranch();
    session.branch(edited);
    carrySettings(session, left);
    const carried = session.getBranch().filter((entry) =>
      entry.type === "custom" && ["ohmygame-native-reasoning", "ohmygame-native-fast-mode"].includes(entry.customType));
    expect(carried.map((entry) => entry.type === "custom" && entry.data)).toEqual([
      { version: 1, ...{ provider: model.provider, model: model.id }, level: "xhigh" },
      { version: 1, ...{ provider: model.provider, model: model.id }, enabled: true },
    ]);
    expect(await conversations.nativeFastMode(project, chat, model)).toBe(true);
    // It belongs to the model it was turned on for.
    expect(await conversations.nativeFastMode(project, chat, { ...model, id: "other" })).toBe(false);
  });

  it("doesn't write the model again when moving back to where it was already chosen", async () => {
    const project = await createProject(), conversations = new ConversationManager();
    const chat = await conversations.create(project);
    const session = conversations.open(project, chat);
    session.appendModelChange("fixture", "b");
    const kept = session.getLeafId()!;
    session.appendModelChange("fixture", "c");
    session.appendModelChange("fixture", "b");
    const left = session.getBranch();
    session.branch(kept);
    carrySettings(session, left);
    expect(session.getLeafId()).toBe(kept);
  });

  it("writes the model again when a later response ran on another", async () => {
    const project = await createProject(), conversations = new ConversationManager();
    const chat = await conversations.create(project);
    const session = conversations.open(project, chat);
    session.appendModelChange("fixture", "a");
    session.appendMessage({ role: "assistant", provider: "fixture", model: "b", content: [], stopReason: "stop", timestamp: Date.now() } as never);
    const kept = session.getLeafId()!;
    session.appendModelChange("fixture", "a");
    const left = session.getBranch();
    session.branch(kept);
    carrySettings(session, left);
    expect(session.buildSessionContext().model).toEqual({ provider: "fixture", modelId: "a" });
  });

  it("falls back from deleted accounts after restart and when restoring an old branch", async () => {
    const project = await createProject();
    let removed = false;
    const resolve = (_runtime: unknown, id: string) => removed && id === "work" ? "system" : id;
    const conversations = new ConversationManager(undefined, resolve);
    const chat = await conversations.create(project);
    const manager = conversations.open(project, chat);
    appendCompletedTurn(manager, "Hello", "Shared history");
    conversations.setAccountProfile(project, chat, "codex-cli", "work");
    manager.appendCustomEntry("ohmygame-native-session", { version: 2, runtime: "codex-cli", profileId: "work", state: "ready", sessionId: "work-thread" });
    const oldLeaf = manager.getLeafId()!;
    expect(latestNativeSession(manager.getBranch(), "codex-cli", "work")?.sessionId).toBe("work-thread");
    removed = true;
    const reopened = new ConversationManager(undefined, resolve);
    const stored = (await reopened.get(project, chat.summary.id))!;
    const restored = reopened.open(project, stored);
    const entries = restored.getBranch().length;
    expect(await reopened.accountProfileId(project, stored, "codex-cli")).toBe("system");
    // Reading the fallback writes nothing; the deleted account's marker no longer matches.
    expect(restored.getBranch()).toHaveLength(entries);
    expect(latestNativeSession(restored.getBranch(), "codex-cli", "system")).toBeUndefined();
    restored.branch(oldLeaf);
    restored.appendCustomEntry("restored-branch", {});
    expect(await reopened.accountProfileId(project, stored, "codex-cli")).toBe("system");
    expect(latestNativeSession(restored.getBranch(), "codex-cli", "system")).toBeUndefined();
    expect(restored.getBranch().filter((entry) => entry.type === "message")).toHaveLength(2);
  });

  it("reports the latest response's speed, cache hits and context until it is compacted", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const session = SessionManager.create(project.workspacePath, sessionDirectory(project));
    session.appendMessage({ role: "user", content: "Add a pause menu", timestamp: Date.now() } as never);
    const stored = { summary: { id: session.getSessionId() } as never, sessionPath: session.getSessionFile()! };
    expect(await conversations.lastResponse(project, stored)).toBeUndefined();
    session.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop",
      usage: { input: 1500, output: 420, cacheRead: 9300, cacheWrite: 0, totalTokens: 11220, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now() - 5000,
    } as never);
    const last = await conversations.lastResponse(project, stored);
    expect(last).toMatchObject({ outputTokens: 420, cacheHitPercent: 86, contextTokens: 11220 });
    expect(last?.tokensPerSecond).toBeGreaterThan(70);
    session.appendCompaction("Summary", session.getLeafId()!, 11220);
    expect(await conversations.lastResponse(project, stored)).not.toHaveProperty("contextTokens");
  });

  it.each([
    { output: 310, tokensPerSecond: 34 },
    { output: 20, tokensPerSecond: 0 },
    { output: 0, tokensPerSecond: 2 },
    { output: 0, tokensPerSecond: undefined },
    { output: 20, tokensPerSecond: undefined },
  ])("prefers Codex turn figures with output=$output and speed=$tokensPerSecond", async ({ output, tokensPerSecond }) => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const session = SessionManager.create(project.workspacePath, sessionDirectory(project));
    session.appendMessage({ role: "user", content: "Ship it", timestamp: Date.now() } as never);
    const stored = { summary: { id: session.getSessionId() } as never, sessionPath: session.getSessionFile()! };
    session.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Working" }], stopReason: "toolUse",
      api: "ohmygame-native", provider: "codex-cli", model: "gpt-test",
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now() - 5000,
    } as never);
    // The final request may have no output, and its message's span is not
    // the turn's duration. A missing measurement must not use that span.
    session.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop",
      api: "ohmygame-native", provider: "codex-cli", model: "gpt-test",
      usage: { input: 204, output, cacheRead: 171479, cacheWrite: 0, totalTokens: 171683 + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now() - 2000,
      ...(tokensPerSecond !== undefined ? { responseTokensPerSecond: tokensPerSecond } : {}),
      cacheHitPercent: 92,
    } as never);
    const last = await conversations.lastResponse(project, stored);
    expect(last).toMatchObject({
      outputTokens: output,
      cacheHitPercent: 92,
      cacheScope: "turn",
      contextTokens: 171683 + output,
    });
    if (tokensPerSecond !== undefined)
      expect(last).toMatchObject({ tokensPerSecond, speedScope: "turn" });
    else {
      expect(last).not.toHaveProperty("tokensPerSecond");
      expect(last).not.toHaveProperty("speedScope");
    }
    session.appendCompaction("Summary", session.getLeafId()!, 171683 + output);
    expect(await conversations.lastResponse(project, stored)).not.toHaveProperty("contextTokens");
  });

  it("hides the speed of Codex messages the turn could not measure", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const session = SessionManager.create(project.workspacePath, sessionDirectory(project));
    session.appendMessage({ role: "user", content: "Ship it", timestamp: Date.now() } as never);
    const stored = { summary: { id: session.getSessionId() } as never, sessionPath: session.getSessionFile()! };
    // The fast flush that once divided a whole request's output by a 2 s tail:
    // without measured figures no speed shows, however long or short the span.
    session.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop",
      api: "ohmygame-native", provider: "codex-cli", model: "gpt-test",
      usage: { input: 1500, output: 420, cacheRead: 9300, cacheWrite: 0, totalTokens: 11220, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now() - 5000,
    } as never);
    const last = await conversations.lastResponse(project, stored);
    expect(last).toMatchObject({ outputTokens: 420, cacheHitPercent: 86, contextTokens: 11220 });
    expect(last).not.toHaveProperty("tokensPerSecond");
    expect(last).not.toHaveProperty("cacheScope");
  });

  it("keeps the span for other runtimes' messages beside Codex ones", async () => {
    const project = await createProject();
    const conversations = new ConversationManager();
    const session = SessionManager.create(project.workspacePath, sessionDirectory(project));
    session.appendMessage({ role: "user", content: "Ship it", timestamp: Date.now() } as never);
    const stored = { summary: { id: session.getSessionId() } as never, sessionPath: session.getSessionFile()! };
    session.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop",
      usage: { input: 1500, output: 420, cacheRead: 9300, cacheWrite: 0, totalTokens: 11220, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now() - 5000,
    } as never);
    const last = await conversations.lastResponse(project, stored);
    expect(last).toMatchObject({ outputTokens: 420, cacheHitPercent: 86, contextTokens: 11220 });
    expect(last?.tokensPerSecond).toBeGreaterThan(70);
    expect(last).not.toHaveProperty("cacheScope");
  });

  it("measures a Codex turn's figures from its usage reports", () => {
    // A turn whose first request misses the cache and whose follow-ups hit
    // it. Codex's inputTokens already includes the cached tokens.
    const figures: TurnFigures = { startedAt: 1_000, prompt: 0, cached: 0 };
    foldUsageReport(figures, { inputTokens: 14_000, cachedInputTokens: 0, outputTokens: 500 }, { outputTokens: 20_000 });
    foldUsageReport(figures, { inputTokens: 15_050, cachedInputTokens: 13_950, outputTokens: 400 }, { outputTokens: 20_400 });
    // A repeated report adds nothing.
    foldUsageReport(figures, { inputTokens: 15_050, cachedInputTokens: 13_950, outputTokens: 400 }, { outputTokens: 20_400 });
    foldUsageReport(figures, { inputTokens: 14_450, cachedInputTokens: 14_200, outputTokens: 100 }, { outputTokens: 20_500 });
    // Baseline 19 500 (the first report's total less its own request), so the
    // turn wrote 1 000 tokens in 100 s; 28 150 of 43 500 prompt tokens served
    // from the cache, though every request after the first hit it almost fully.
    expect(turnFiguresAt(figures, 101_000)).toEqual({ tokensPerSecond: 10, cacheHitPercent: 65 });
  });

  it("clamps a Codex report's cached share to its prompt", () => {
    const figures: TurnFigures = { startedAt: 0, prompt: 0, cached: 0 };
    foldUsageReport(figures, { inputTokens: 1_000, cachedInputTokens: 5_000, outputTokens: 10 }, { outputTokens: 10 });
    expect(turnFiguresAt(figures, 10_000)).toMatchObject({ cacheHitPercent: 100 });
  });

  it("counts identical Codex requests when totals grow and ignores repeated reports", () => {
    const figures: TurnFigures = { startedAt: 0, prompt: 0, cached: 0 };
    foldUsageReport(figures, { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 },
      { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 });
    const hit = { inputTokens: 100, cachedInputTokens: 100, outputTokens: 10 };
    for (const total of [
      { inputTokens: 200, cachedInputTokens: 100, outputTokens: 20 },
      { inputTokens: 300, cachedInputTokens: 200, outputTokens: 30 },
    ]) {
      foldUsageReport(figures, hit, total);
      foldUsageReport(figures, hit, total);
    }
    expect(figures).toMatchObject({ prompt: 300, cached: 200 });
    expect(turnFiguresAt(figures, 10_000)).toEqual({ tokensPerSecond: 3, cacheHitPercent: 67 });
  });

  it("counts zero-output Codex requests when cumulative input grows", () => {
    const figures: TurnFigures = { startedAt: 0, prompt: 0, cached: 0 };
    const miss = { inputTokens: 100, cachedInputTokens: 0, outputTokens: 0 };
    foldUsageReport(figures, miss, { inputTokens: 100, cachedInputTokens: 0, outputTokens: 0 });
    foldUsageReport(figures, miss, { inputTokens: 200, cachedInputTokens: 0, outputTokens: 0 });
    foldUsageReport(figures, { inputTokens: 100, cachedInputTokens: 100, outputTokens: 10 },
      { inputTokens: 300, cachedInputTokens: 100, outputTokens: 10 });
    expect(figures).toMatchObject({ prompt: 300, cached: 100 });
    expect(turnFiguresAt(figures, 10_000)).toMatchObject({ cacheHitPercent: 33 });
  });

  it("reports only the cache hit when the turn's output cannot be measured", () => {
    // Reports without thread totals leave the baseline unknown, so no speed.
    const figures: TurnFigures = { startedAt: 1_000, prompt: 0, cached: 0 };
    foldUsageReport(figures, { inputTokens: 100, cachedInputTokens: 0, outputTokens: 50 }, undefined);
    foldUsageReport(figures, { inputTokens: 100, cachedInputTokens: 100, outputTokens: 50 }, undefined);
    expect(turnFiguresAt(figures, 61_000)).toEqual({ cacheHitPercent: 50 });
  });

  it("keeps a measured Codex throughput that rounds to zero", () => {
    const figures: TurnFigures = { startedAt: 0, prompt: 0, cached: 0 };
    foldUsageReport(figures, { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 }, { outputTokens: 20 });
    expect(turnFiguresAt(figures, 100_000)).toEqual({ tokensPerSecond: 0, cacheHitPercent: 0 });
  });

  it("normalizes deterministic fallback titles", () => {
    expect(defaultConversationTitle("   ")).toBe("New conversation");
    expect(defaultConversationTitle("hello\n    world")).toBe("hello world");
    expect(defaultConversationTitle("x".repeat(100))).toBe(`${"x".repeat(77)}...`);
  });
});

async function createProject(): Promise<ProjectState> {
  const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-conversations-"));
  return {
    id: path.basename(directory),
    name: "Project",
    type: "web-game",
    updatedAt: new Date(0).toISOString(),
    workspacePath: path.join(directory, "workspace"),
    preview: { status: "waiting" },
  };
}

function sessionDirectory(project: ProjectState): string {
  return path.join(path.dirname(project.workspacePath), "session");
}

function appendCompletedTurn(session: SessionManager, prompt: string, response: string, image?: string): void {
  session.appendMessage({ role: "user", content: image ? [{ type: "text", text: prompt }, { type: "image", mimeType: "image/png", data: image }] : prompt, timestamp: Date.now() } as never);
  session.appendMessage({
    role: "assistant",
    provider: "claude-code-cli",
    model: "sonnet",
    content: [{ type: "text", text: response }],
    stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: Date.now(),
  } as never);
}
