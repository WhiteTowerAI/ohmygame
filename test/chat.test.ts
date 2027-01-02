// Chats (M6): entries, events and the record in .ohmygame/chats/, driven by the scripted fake agent.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { chatModule, EngineError, defineEntry, fakeDriver, previewModule, projectModule, startEngine, Type, type AgentDriver, type RunningEngine } from "../packages/engine/src/index.ts";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import { discoverAgentCommands, INTERRUPTED_NOTICE, mediaFileStat, producedMediaFiles, readImageFiles, reconcileMediaFiles } from "../packages/engine/src/chat/chats.ts";
import { chatUsage } from "../packages/engine/src/chat/describe.ts";
import { checkpointDiff, clearHistory, countTextLines, forgetProjectHashes, saveCheckpoint, snapshot } from "../packages/engine/src/chat/checkpoints.ts";
import { laterTime } from "../packages/engine/src/chat/later.ts";
import { appendItem, appendMeta, appendTurn, createChat, deleteChat, extractDiagnosticsFromText, forgetProjectChats, handoffOf, listChats, listChatSummaries, readChat, redactDiagnosticText, sanitizeDiagnostics, sanitizeProxyHost } from "../packages/engine/src/chat/store.ts";
import { MAX_THINK_BUFFER, stripThinking, ThinkingStripper } from "../packages/engine/src/chat/thinking.ts";
import { describeUsageRows, usageRows } from "../packages/engine/src/chat/usage.ts";
import { mediaUsageRows, recordMediaUsage } from "../packages/engine/src/generate/usage.ts";
import { estimateTokenCost, lookupModelsDevCosts } from "../packages/engine/src/providers/custom.ts";
import { MAX_FILES } from "../packages/engine/src/project/contents.ts";
import { CHAT_HEADER, CWD_HEADER, type ChatItem, type ChatSummary, type EngineEvent, type JobState } from "../packages/protocol/src/index.ts";

let temp: string;
let project: string;
let engine: RunningEngine;
let client: EngineClient;

async function start(idleMs = 60_000) {
  engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), previewModule(), chatModule({ drivers: { fake: fakeDriver }, idleMs, laterTickMs: 50 })] });
  client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
}

beforeEach(async () => {
  temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-chat-")));
  project = path.join(temp, "game");
  mkdirSync(project);
  writeFileSync(path.join(project, "ohmygame.json"), "{}\n");
  await start();
});

afterEach(async () => {
  await engine.close();
  rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
});

type Turn = { chat: ChatSummary; items: ChatItem[] };
const send = async (text: string, extra: Record<string, unknown> = {}) => (await client.run("chat_send", { text, ...extra })).data as Turn;
const sendLater = async (text: string, extra: Record<string, unknown> = {}) => {
  const response = await client.call("chat_send", { text, ...extra }, { wait: 0 });
  if (!("job" in response)) throw new Error(`Expected a running job, got ${JSON.stringify(response)}`);
  return response.job;
};
/** How a turn sent with `sendLater` ended. */
const finished = async (job: JobState): Promise<{ status: string; text?: string }> => {
  const response = await client.job(job.id, 10_000);
  if ("result" in response) return { status: "succeeded", text: response.result.text };
  if ("error" in response) return { status: response.error.code, text: response.error.message };
  if ("job" in response && response.job.status !== "running") return { status: response.job.status };
  throw new Error("The turn didn't end");
};
const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("Expected it to fail");
    },
    (cause: unknown) => {
      if (!(cause instanceof EngineCallError)) throw cause;
      return cause.body;
    },
  );
const texts = (items: ChatItem[]) => items.map((item) => `${item.kind}:${"text" in item ? item.text : "title" in item ? item.title : ""}`);

/** Engine events from the start, until `until` matches one. */
async function eventsUntil(until: (event: EngineEvent) => boolean): Promise<EngineEvent[]> {
  const controller = new AbortController();
  const seen: EngineEvent[] = [];
  const timer = setTimeout(() => controller.abort(), 10_000);
  for await (const event of client.events({ signal: controller.signal })) {
    seen.push(event);
    if (until(event)) break;
  }
  clearTimeout(timer);
  controller.abort();
  return seen.filter((event) => event.type.startsWith("chat."));
}
/** Waits until the fake's "slow please" reply has written its first line; the stream replays from the start, so any delta could be an earlier reply's. */
const slowReplying = () => eventsUntil((event) => event.type === "chat.delta" && (event.data as { text: string }).text.startsWith("1\n"));
/** Waits until the project's latest chat is idle again. */
async function idle(): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    const { chats } = (await client.run("chats")).data as { chats: ChatSummary[] };
    if (chats[0]?.status === "idle") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The chat never went idle");
}
const status = (value: string) => (event: EngineEvent) => event.type === "chat.status" && (event.data as { status: string }).status === value;
const itemOf = (kind: string) => (event: EngineEvent) => event.type === "chat.item" && (event.data as { item: ChatItem }).item.kind === kind;

describe("chats", () => {
  test("a message gets the agent's reply as a result, as events and in the project's record", async () => {
    const turn = await send("hello there");
    expect(turn.chat).toMatchObject({ agent: "fake", title: "hello there", status: "idle", project, permission: "auto", auto: true });
    expect(texts(turn.items)).toEqual(["user:hello there", "agent:You said: hello there"]);

    // Everything a frontend needs to follow along: the item appears, its text streams in, then it is complete.
    let replied = false;
    const events = await eventsUntil((event) => (replied ||= itemOf("agent")(event)) && status("idle")(event));
    const shapes = events.map((event) => {
      const data = event.data as { item?: ChatItem | string; text?: string; status?: string };
      if (event.type === "chat.delta") return `delta:${data.text}`;
      if (event.type === "chat.status") return `status:${data.status}`;
      if (event.type === "chat.changed") return "changed";
      const item = data.item as ChatItem;
      return `item:${texts([item])[0]}`;
    });
    expect(shapes).toEqual([
      "changed", // the chat was created
      "status:idle", // the agent started
      "item:user:hello there",
      "status:working",
      "item:agent:",
      "delta:You said: ",
      "delta:hello there",
      "item:agent:You said: hello there",
      "status:idle",
    ]);

    const file = path.join(project, ".ohmygame/chats", `${turn.chat.id}.jsonl`);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0].meta).toMatchObject({ version: 1, id: turn.chat.id, agent: "fake" });
    expect(lines.filter((line) => line.item).map((line) => texts([line.item])[0])).toEqual(["user:hello there", "agent:You said: hello there"]);

    const list = (await client.run("chats")).data as { chats: ChatSummary[]; agents: { name: string }[]; defaultPermission: string };
    expect(list.chats.map((chat) => chat.id)).toEqual([turn.chat.id]);
    expect(list.agents.map((agent) => agent.name)).toEqual(["fake"]);
    expect(list.defaultPermission).toBe("auto");
    expect((await client.run("chat_show")).text).toBe(`Chat ${turn.chat.id} with Fake agent (idle): hello there\nYou [1]: hello there\nFake agent: You said: hello there`);

    // The next message goes to the same chat; --agent starts another.
    expect((await send("again")).chat.id).toBe(turn.chat.id);
    expect((await send("new one", { agent: "fake" })).chat.id).not.toBe(turn.chat.id);

    // Default permission mode for new chats honors chat.auto=off and chat.permission overrides.
    await client.run("config_set", { key: "chat.auto", value: "off" }, { yes: true });
    expect((await client.run("chats")).data).toMatchObject({ defaultPermission: "accept-edits" });
    expect((await client.run("chat_start", {})).data).toMatchObject({ permission: "accept-edits" });
    await client.run("config_set", { key: "chat.permission", value: "ask" }, { yes: true });
    expect((await client.run("chats")).data).toMatchObject({ defaultPermission: "ask" });
    expect((await client.run("chat_start", {})).data).toMatchObject({ permission: "ask" });
    await client.run("config_unset", { key: "chat.permission" }, { yes: true });
    await client.run("config_unset", { key: "chat.auto" }, { yes: true });
    expect((await client.run("chats")).data).toMatchObject({ defaultPermission: "auto" });
  });

  test("a message about the open canvas board tells the agent the board and the selected nodes", async () => {
    mkdirSync(path.join(project, ".ohmygame/canvas/boards"), { recursive: true });
    writeFileSync(path.join(project, ".ohmygame/canvas/index.json"), JSON.stringify({ version: 1, boards: [{ id: "b1", name: "Levels" }], documents: [] }));
    writeFileSync(path.join(project, ".ohmygame/canvas/boards/b1.json"), JSON.stringify({ version: 2, viewport: { width: 1280, height: 720 }, nodes: [{ id: "hero", type: "image", title: "Hero", position: { x: 0, y: 0 }, data: {} }, { id: "note", type: "text", position: { x: 0, y: 0 }, data: {} }], edges: [] }));
    const turn = await send("make it bigger", { board: "b1", nodes: ["hero", "gone"] });
    expect(turn.items[0]).toMatchObject({ kind: "user", text: "make it bigger", canvas: { name: "Levels", selected: 1 } });
    expect(texts(turn.items)[1]).toBe('agent:You said: make it bigger\n\n(The person has canvas board "Levels" (b1) open, with this node selected: hero "Hero" (image). Focus on the selected node and change related nodes only as needed. Run `omg canvas read --board b1` to inspect it, and pass `--board b1` on canvas reads, edits, imports, and generations targeting this board.)');
    // A board removed meanwhile: the message goes without it.
    const gone = await send("and now?", { board: "nope" });
    expect(gone.items[0]).not.toHaveProperty("canvas");
    expect(texts(gone.items)[1]).toBe("agent:You said: and now?");

    // The main design document (`design` in ohmygame.json): told when new to the agent and when it changes, not every turn.
    mkdirSync(path.join(project, "docs"), { recursive: true });
    writeFileSync(path.join(project, "docs/gdd.md"), "# Meteor Run\n\nDodge the rocks.");
    writeFileSync(path.join(project, "docs/notes.md"), "Faster rocks.");
    writeFileSync(path.join(project, "ohmygame.json"), JSON.stringify({ design: "docs/gdd.md" }));
    const told = '\n\n(The project\'s main design document is "docs/gdd.md" (read it directly when relevant). Use it as design context; the person\'s current request takes priority.)';
    expect(texts((await send("one")).items)[1]).toBe(`agent:You said: one${told}`);
    expect(texts((await send("two")).items)[1]).toBe("agent:You said: two");
    writeFileSync(path.join(project, "docs/gdd.md"), "# Meteor Run\n\nDodge the rocks. Grab the stars.");
    expect(texts((await send("three")).items)[1]).toContain('"docs/gdd.md" (changed since you were last told; ');
    // A document sent with the message: a copy as it was, and the chat names it.
    const sent = await send("tighten these", { document: "docs/notes.md" });
    expect(sent.items[0]).toMatchObject({ document: "notes" });
    expect(texts(sent.items)[1]).toContain('(The person attached the document "docs/notes.md" as a reference snapshot.');
    expect(texts(sent.items)[1]).toMatch(/\n\nFaster rocks\.\)$/);
    await expect(send("and this", { document: "docs/nope.md" })).rejects.toThrow("There is no document docs/nope.md.");
    // Saving the selected pictures' style as a Skill.
    const style = await send("keep this look", { board: "b1", nodes: ["hero"], skill: true, style: true });
    expect(style.items[0]).toMatchObject({ skill: true, style: true });
    expect(texts(style.items)[1]).toBe("agent:Saved the style as level-tips.");
    await expect(send("no pictures", { skill: true, style: true })).rejects.toThrow("--style goes with --skill");
  });

  test("canvasContext skips redundant re-injection when the board is unchanged and re-injects once a board changes", async () => {
    mkdirSync(path.join(project, ".ohmygame/canvas/boards"), { recursive: true });
    writeFileSync(
      path.join(project, ".ohmygame/canvas/index.json"),
      JSON.stringify({ version: 1, boards: [{ id: "b1", name: "Levels" }, { id: "b2", name: "Bosses" }] }),
    );
    const writeB1 = (nodes: unknown[]) =>
      writeFileSync(path.join(project, ".ohmygame/canvas/boards/b1.json"), JSON.stringify({ version: 2, viewport: { width: 1280, height: 720 }, nodes, edges: [] }));
    writeB1([
      { id: "hero", type: "image", title: "Hero", position: { x: 0, y: 0 }, data: {} },
      { id: "note", type: "text", title: "Note", position: { x: 0, y: 0 }, data: { text: "v1" } },
    ]);
    writeFileSync(path.join(project, ".ohmygame/canvas/boards/b2.json"), JSON.stringify({ version: 2, viewport: { width: 1280, height: 720 }, nodes: [], edges: [] }));

    // Turn 1: first time seeing b1 -> injects full board + selection context.
    const t1 = await send("first", { board: "b1", nodes: ["hero"] });
    expect(t1.items[0]).toMatchObject({ kind: "user", canvas: { name: "Levels", selected: 1 } });
    expect(texts(t1.items)[1]).toContain('The person has canvas board "Levels" (b1) open');
    expect(texts(t1.items)[1]).toContain("omg canvas read --board b1");

    // Turn 2: identical board + selection + revision -> omits redundant prompt injection while keeping UI badge.
    const t2 = await send("second", { board: "b1", nodes: ["hero"] });
    expect(t2.items[0]).toMatchObject({ kind: "user", canvas: { name: "Levels", selected: 1 } });
    expect(texts(t2.items)[1]).toBe("agent:You said: second");

    // Turn 3: selection changed while board itself is unchanged -> reports new selection without nudging canvas_read.
    const t3 = await send("third", { board: "b1", nodes: ["note"] });
    expect(t3.items[0]).toMatchObject({ kind: "user", canvas: { name: "Levels", selected: 1 } });
    expect(texts(t3.items)[1]).toContain('note "Note" (text)');
    expect(texts(t3.items)[1]).toContain("board itself is unchanged");
    expect(texts(t3.items)[1]).not.toContain("omg canvas read");

    // Turn 4: board content changes -> re-injects with changed notice and canvas read hint.
    writeB1([
      { id: "hero", type: "image", title: "Hero", position: { x: 0, y: 0 }, data: {} },
      { id: "note", type: "text", title: "Note", position: { x: 0, y: 0 }, data: { text: "v2" } },
    ]);
    const t4 = await send("fourth", { board: "b1", nodes: ["note"] });
    expect(texts(t4.items)[1]).toContain("The board changed since you were last told");
    expect(texts(t4.items)[1]).toContain("`omg canvas read --board b1`");

    // Turn 5: same revised board again -> skipped again.
    const t5 = await send("fifth", { board: "b1", nodes: ["note"] });
    expect(texts(t5.items)[1]).toBe("agent:You said: fifth");

    // Turn 6: a new job record for b1 changes its revision -> re-injects.
    mkdirSync(path.join(project, ".ohmygame/jobs"), { recursive: true });
    writeFileSync(
      path.join(project, ".ohmygame/jobs/j1.json"),
      JSON.stringify({ id: "j1", toolId: "generate-image", createdAt: "2026-12-18T00:00:00.000Z", status: "succeeded", title: "Hero", context: { boardId: "b1", nodeId: "hero" }, run: { files: [{ assetId: "a1", path: "hero.png" }] } }),
    );
    const t6 = await send("sixth", { board: "b1", nodes: ["note"] });
    expect(texts(t6.items)[1]).toContain("The board changed since you were last told");

    // Turn 7: a failed prepare() (e.g. missing document) must NOT commit canvasTold for b2 before delivery.
    await expect(send("bad doc", { board: "b2", document: "docs/missing.md" })).rejects.toThrow("There is no document docs/missing.md.");
    const t7 = await send("seventh", { board: "b2" });
    expect(texts(t7.items)[1]).toContain('The person has canvas board "Bosses" (b2) open');
    expect(texts(t7.items)[1]).not.toContain("changed since you were last told");

    // Turn 8: rewinding via chat_edit resets canvasTold so a subsequent turn re-injects board context cleanly.
    const firstUserId = t1.items.find((item) => item.kind === "user")!.id;
    await client.run("chat_edit", { item: firstUserId, text: "rewound" });
    const afterEdit = await send("after rewind", { board: "b2" });
    expect(texts(afterEdit.items)[1]).toContain('The person has canvas board "Bosses" (b2) open');
  });

  test("elements picked in the game go with a message: the agent is told where they are, the chat names them", async () => {
    const start = { tag: "button", text: "  Start ", selector: "#menu > button.start", box: { x: 10.4, y: 20, width: 120, height: 32.6 }, page: "/" };
    const turn = await send("make this bigger", { elements: [start, { tag: "canvas", selector: "canvas", box: { x: 0, y: 0, width: 800, height: 600 }, page: "/level.html" }] });
    expect(turn.items[0]).toMatchObject({ kind: "user", text: "make this bigger", elements: ['<button> "Start"', "<canvas>"] });
    expect(texts(turn.items)[1]).toBe(
      'agent:You said: make this bigger\n\n(The person picked these elements in the game preview:\n- <button> "Start" on page /; CSS path: #menu > button.start; viewport box: x 10, y 20, 120×33\n- <canvas> on page /level.html; CSS path: canvas; viewport box: x 0, y 0, 800×600\nLocate them in the project\'s source from the text, classes, and structure; trace script-created elements to the component, template, or script that creates them.)',
    );
    expect((await client.run("chat_show")).text).toContain(']: make this bigger [picked in the game: <button> "Start", <canvas>]');
    // What a page can't have made: a tag that isn't one.
    await expect(send("and this", { elements: [{ ...start, tag: "<script>" }] })).rejects.toThrow();
  });

  test("@ names a plugin or a Skill: the agent is told its commands or to use it; other words stay as written", async () => {
    // A plugin is one installed whose name starts commands: here the preview module's stand in for a plugin's, alongside an unstarred plugin with a bundled Skill.
    mkdirSync(path.join(temp, "home", "plugins", "kit", "skills", "kit-maps"), { recursive: true });
    writeFileSync(path.join(temp, "home", "plugins", "kit", "omg-plugin.json"), JSON.stringify({ name: "kit", version: "1.0.0", description: "Maps", skills: "./skills" }));
    writeFileSync(path.join(temp, "home", "plugins", "kit", "skills", "kit-maps", "SKILL.md"), "---\nname: kit-maps\ndescription: Maps.\n---\n");
    writeFileSync(path.join(temp, "home", "plugins.json"), JSON.stringify({ plugins: { preview: {}, kit: {} } }));
    mkdirSync(path.join(project, ".agents/skills/level-tips"), { recursive: true });
    writeFileSync(path.join(project, ".agents/skills/level-tips/SKILL.md"), "---\nname: level-tips\ndescription: Tips.\n---\n");
    const said = texts((await send("try @preview with @level-tips and @kit or @kit-maps, mail me@example.com @nobody")).items)[1]!;
    expect(said).toMatch(/\n\n\(The person names these with @:\n- @preview is the plugin preview; its commands: `omg preview[^`]*` \(/);
    expect(said).toContain("\n- @level-tips is the Skill level-tips: use it");
    expect(said).toContain("\n- @kit is the plugin kit (bundled Skill: `omg skill show kit-maps --plugin kit`)");
    expect(said).toContain("\n- @kit-maps is the Skill kit-maps (from plugin kit; read it with `omg skill show kit-maps --plugin kit`): use it)");
    // Starring a skills-only plugin still tells the agent which bundled Skill to use when `@kit` is mentioned.
    writeFileSync(path.join(project, "ohmygame.json"), JSON.stringify({ plugins: ["kit"] }));
    const starredSaid = texts((await send("try @kit")).items)[1]!;
    expect(starredSaid).toContain("- @kit is the plugin kit (use Skill: kit-maps)");
    writeFileSync(path.join(project, "ohmygame.json"), "{}");
    expect(said.split("(The person names")[1]).not.toMatch(/nobody|example/);
    // CJK-adjacent and bracketed mentions resolve cleanly, while emails (including ASCII `s`/`k` endings and
    // accented European locals), scoped packages, domain continuations, and homoglyphs stay ignored.
    const cjkSaid = texts(
      (
        await send(
          "帮我用@kit-maps做地图，参考（@preview）和(@level-tips)。" +
            "忽略 docs@kit.com work@kit.io ops@ohmygame.ai feedback@ohmygame.ai josé@kit.com café@kit @Kit " +
            "请安装@ohmygame/game-sdk 帮我用@kit/foo 帮我用@kit.com @kit@preview",
        )
      ).items,
    )[1]!;
    expect(cjkSaid).toContain("- @kit-maps is the Skill kit-maps (from plugin kit; read it with `omg skill show kit-maps --plugin kit`): use it");
    expect(cjkSaid).toContain("- @preview is the plugin preview;");
    expect(cjkSaid).toContain("- @level-tips is the Skill level-tips: use it");
    expect(cjkSaid).not.toContain("- @kit is the plugin kit");
    expect(cjkSaid).not.toContain("- @ohmygame is the Skill ohmygame");
    // Sentence-final punctuation still resolves a valid mention.
    expect(texts((await send("try @kit.")).items)[1]).toContain("- @kit is the plugin kit");
    // Quoted, inline code (including adjacent `@` without gluing), and multiline fenced code blocks are ignored.
    expect(
      texts(
        (
          await send(
            "> try @level-tips\nwhat does `@preview` do?\n用`code`@kit 和 @ki`x`t\n```js\nconst a = 1;\n// @kit\n```",
          )
        ).items,
      )[1],
    ).not.toContain("(The person names");
  });

  test("tool calls show as items, and a question waits for whoever answers first", async () => {
    const { data } = await client.run("chat_start", { mode: "accept-edits" });
    const chat = (data as ChatSummary).id;
    const job = await sendLater("use a tool, then ask");
    const events = await eventsUntil(status("waiting"));
    const question = (events.find(itemOf("confirm"))!.data as { item: ChatItem }).item;
    expect(question).toMatchObject({ kind: "confirm", title: "Write notes.txt", always: true });
    const waiting = await client.job(job.id);
    expect("job" in waiting && waiting.job.progress?.message).toContain(`omg chat answer ${question.id} yes --chat ${chat}`);

    expect((await client.run("chat_answer", { question: question.id, answer: "always" })).text).toBe("Answered always: Write notes.txt");
    const done = await finished(job);
    expect(done.text).toBe("  · Ran omg status\n  ? [3] Write notes.txt (notes.txt in the project): always\nFake agent: Got always.\nFake agent: You said: use a tool, then ask");
    expect(await failure(client.run("chat_answer", { question: question.id, answer: "no" }))).toMatchObject({ code: "conflict", message: `Question ${question.id} was already answered always.` });
    expect(await failure(client.run("chat_answer", { question: "99", answer: "yes" }))).toMatchObject({ code: "not_found" });

    // "Always" lasts the chat, after the engine restarts too: the same question is answered without asking.
    for (const restart of [false, true]) {
      if (restart) {
        await engine.close();
        await start();
      }
      const again = await send("use a tool, then ask");
      expect(again.items.filter((item) => item.kind === "confirm")).toEqual([]);
      expect(texts(again.items)).toContain("agent:Got always.");
    }
  });

  test("stopping ends the turn, by entry or by cancelling the job; questions left open are answered no", async () => {
    const slow = await sendLater("slow please");
    await slowReplying();
    expect((await client.run("status")).data).toMatchObject({
      activeChats: [{ chat: expect.any(String), project, status: "working" }],
      events: { boot: expect.any(String), latest: expect.any(Number) },
    });
    expect((await client.run("chat_stop")).data).toMatchObject({ stopped: true });
    const stopped = await finished(slow);
    expect(stopped.status).toBe("succeeded");
    expect(stopped.text).toMatch(/^Fake agent: 1\n.*\n {2}— Stopped\.$/s);
    expect(((await client.run("status")).data as { activeChats?: unknown[] }).activeChats).toBeUndefined();

    const cancelled = await sendLater("slow again");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await client.cancel(cancelled.id);
    expect((await finished(cancelled)).status).toBe("cancelled");
    await idle();

    const asking = await sendLater("ask me", { mode: "accept-edits" });
    await eventsUntil(itemOf("confirm"));
    expect((await client.run("status")).data).toMatchObject({ activeChats: [{ chat: expect.any(String), project, status: "waiting" }] });
    await client.run("chat_stop");
    expect((await finished(asking)).text).toMatch(/^ {2}\? \[\d+\] Write notes\.txt \(notes\.txt in the project\): no\n {2}— Stopped\.$/);
    expect((await client.run("chat_stop")).data).toMatchObject({ stopped: false });

    // Stopped straight away, while the files are noted and the agent hasn't the message yet: it stops once it has it.
    // Once the message is in the chat: on a busy machine the stop could otherwise come before the job reached it.
    const early = await sendLater("slow from the start");
    await eventsUntil((event) => itemOf("user")(event) && (event.data as { item: { text?: string } }).item.text === "slow from the start");
    expect((await client.run("chat_stop")).data).toMatchObject({ stopped: true });
    expect((await finished(early)).text).toMatch(/— Stopped\.$/);
  });

  test("renaming, archiving and deleting a chat are told as events; a working chat can't be archived, nor one in use deleted", async () => {
    const { chat } = await send("hello");
    await client.run("chat_rename", { title: "  A   greeting  " });
    const slow = await sendLater("slow please");
    await slowReplying();
    expect(await failure(client.run("chat_archive", { chat: chat.id }))).toMatchObject({ code: "conflict", message: expect.stringContaining("stop it before archiving") });
    await client.run("chat_stop");
    await finished(slow);
    expect(await failure(client.run("chat_delete", { chat: chat.id }, { yes: true }))).toMatchObject({ code: "conflict" });
    await client.run("chat_archive", { chat: chat.id });
    // The latest chat is one in use: none is left.
    expect(await failure(client.run("chat_show"))).toMatchObject({ code: "not_found" });
    const attachmentDir = path.join(project, ".ohmygame", "chats", chat.id, "files");
    mkdirSync(attachmentDir, { recursive: true });
    writeFileSync(path.join(attachmentDir, "orphan.txt"), "bye");
    await client.run("chat_delete", { chat: chat.id }, { yes: true });
    expect(existsSync(path.join(project, ".ohmygame", "chats", chat.id))).toBe(false);
    const changes = (await eventsUntil((event) => event.type === "chat.changed" && !!(event.data as { deleted?: true }).deleted)).filter((event) => event.type === "chat.changed").map((event) => event.data);
    expect(changes).toEqual([
      { chat: chat.id, project, summary: expect.objectContaining({ id: chat.id, title: "" }) },
      { chat: chat.id, project, summary: expect.objectContaining({ title: "A greeting" }) },
      { chat: chat.id, project, summary: expect.objectContaining({ title: "A greeting", archivedAt: expect.any(String) }) },
      { chat: chat.id, project, deleted: true },
    ]);
    expect(await failure(client.run("chat_show", { chat: chat.id }))).toMatchObject({ code: "not_found" });
  });

  test("deleting an archived chat keeps its attachment folder while a branched chat still references it", async () => {
    const pic = path.join(temp, "sample.png");
    writeFileSync(pic, Buffer.from("89504e470d0a1a0a", "hex"));
    const first = await client.run("chat_send", { text: "look at this", images: [pic] });
    const { chat, items } = first.data as { chat: ChatSummary; items: ChatItem[] };
    const userItem = items.find((item) => item.kind === "user");
    const relImage = userItem?.kind === "user" ? userItem.images?.[0] : undefined;
    expect(relImage).toMatch(new RegExp(`^\\.ohmygame/chats/${chat.id}/files/`));
    const fullImage = path.join(project, relImage!);
    expect(existsSync(fullImage)).toBe(true);

    const branched = (await client.run("chat_branch", { chat: chat.id })).data as { chat: ChatSummary };
    await client.run("chat_archive", { chat: chat.id });
    await client.run("chat_delete", { chat: chat.id }, { yes: true });
    // Surviving branch still references the original attachment folder.
    expect(existsSync(fullImage)).toBe(true);

    await client.run("chat_archive", { chat: branched.chat.id });
    await client.run("chat_delete", { chat: branched.chat.id }, { yes: true });
    // Deleting the last chat referencing that folder cleans it up if re-checked; deleting parent after branch removes it.
    expect(existsSync(path.join(project, ".ohmygame", "chats", `${branched.chat.id}.jsonl`))).toBe(false);
  });

  // On Windows nothing keeps it awake yet (keep-awake.ts), and a killed program can't say it stopped.
  test.skipIf(process.platform === "win32")("while an agent works the computer is kept awake, unless power.keepAwake is off", async () => {
    const log = path.join(temp, "awake.log");
    const fake = path.join(temp, "caffeinate");
    writeFileSync(fake, `#!/bin/sh\ntrap 'echo stopped >> "${log}"; exit 0' TERM\necho "$@" >> "${log}"\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
    process.env.OMG_CAFFEINATE = fake;
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    const until = async (count: number) => {
      for (let tries = 0; tries < 500 && lines().length < count; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
      return lines();
    };
    try {
      const slow = await sendLater("slow please");
      // Once the reply begins the turn has started, and with it caffeinate: in a busy suite that takes over 2 s.
      await slowReplying();
      expect(await until(1)).toEqual([`-i -w ${process.pid}`]);
      await client.run("chat_stop");
      await finished(slow);
      expect(await until(2)).toEqual([`-i -w ${process.pid}`, "stopped"]);
      await client.run("config_set", { key: "power.keepAwake", value: "off" });
      const again = await sendLater("slow again");
      // Events come again from the start: the second reply's first delta is the second that starts a reply.
      let starts = 0;
      await eventsUntil((event) => event.type === "chat.delta" && (event.data as { offset: number }).offset === 0 && ++starts > 1);
      await client.run("chat_stop");
      await finished(again);
      expect(lines()).toHaveLength(2);
    } finally {
      delete process.env.OMG_CAFFEINATE;
    }
  });

  test("a message sent while the agent works waits in the queue, goes after the turn, and can be taken out or sent now", async () => {
    const slow = await sendLater("slow please");
    await slowReplying();
    const first = await sendLater("first in line");
    const second = await sendLater("second in line");
    const third = await sendLater("third in line");
    const queued = async () => ((await client.run("chat_show")).data as Turn).chat.queued?.map((waiting) => `${waiting.id} ${waiting.text}`);
    for (let tries = 0; tries < 500 && (await queued())?.length !== 3; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await queued()).toEqual(["q1 first in line", "q2 second in line", "q3 third in line"]);
    expect((await client.run("chat_show")).text).toContain("Queued [q1]: first in line\nQueued [q2]: second in line");

    expect((await client.run("chat_unqueue", { id: "q2" })).text).toBe("Took q2 out of the queue: second in line");
    expect(await finished(second)).toEqual({ status: "failed", text: "Taken out of the queue before it was sent." });
    expect(await failure(client.run("chat_unqueue", { id: "q2" }))).toMatchObject({ code: "not_found" });

    // Send now: the slow turn stops, the third goes (receiving the interrupted notice once), then the first.
    expect((await client.run("chat_send_now", { id: "q3" })).text).toBe("Stopping the turn; q3 goes next.");
    expect((await finished(slow)).text).toMatch(/— Stopped\.$/);
    expect((await finished(third)).text).toBe(`Fake agent: You said: third in line\n\n${INTERRUPTED_NOTICE}`);
    expect((await finished(first)).text).toBe("Fake agent: You said: first in line");
    const { items, chat } = (await client.run("chat_show")).data as Turn;
    expect(items.filter((item) => item.kind === "user").map((item) => "text" in item && item.text)).toEqual(["slow please", "third in line", "first in line"]);
    expect(items).toContainEqual(expect.objectContaining({ kind: "note", text: "Stopped.", about: "stopped" }));
    expect(chat.queued).toBeUndefined();

    // Cancelling a queued message's job takes it out too.
    const again = await sendLater("slow again");
    // The stream replays from the start: the second slow reply's first line is this turn's.
    let slowStarts = 0;
    await eventsUntil((event) => event.type === "chat.delta" && (event.data as { text: string }).text.startsWith("1\n") && ++slowStarts > 1);
    // A queued message with a picture doesn't show up as a change of the turn still running.
    const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const withPic = (await client.call("chat_send", { text: "look at this", images: [picture] }, { wait: 0 })) as { job: JobState };
    for (let tries = 0; tries < 500 && (await queued())?.length !== 1; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    await client.run("chat_stop");
    await finished(again);
    expect((await finished(withPic.job)).status).toBe("succeeded");
    const afterPic = ((await client.run("chat_show")).data as Turn).items;
    expect(afterPic.filter((item) => item.kind === "changes")).toEqual([]);
    const sentPic = afterPic.find((item) => item.kind === "user" && item.text === "look at this");
    expect(sentPic?.kind === "user" && sentPic.images?.length && existsSync(path.join(project, sentPic.images[0]!))).toBe(true);

    // Cancelling a queued message's job takes it out too.
    const thirdSlow = await sendLater("slow once more");
    await eventsUntil((event) => event.type === "chat.delta" && (event.data as { text: string }).text.startsWith("1\n") && ++slowStarts > 2);
    const dropped = await sendLater("never mind");
    for (let tries = 0; tries < 500 && (await queued())?.length !== 1; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await queued()).toEqual([expect.stringMatching(/ never mind$/)]);
    await client.cancel(dropped.id);
    expect((await finished(dropped)).status).toBe("cancelled");
    expect(await queued()).toBeUndefined();
    // Sending with `now: true` on a non-steering driver cuts ahead of queued items and stops the running turn.
    const waitedBehind = await sendLater("behind cut");
    for (let tries = 0; tries < 500 && (await queued())?.length !== 1; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const cutIn = await sendLater("cut in now", { now: true });
    expect((await finished(thirdSlow)).text).toMatch(/— Stopped\.$/);
    expect((await finished(cutIn)).text).toBe(`Fake agent: You said: cut in now\n\n${INTERRUPTED_NOTICE}`);
    expect((await finished(waitedBehind)).text).toBe("Fake agent: You said: behind cut");
  });

  test("a project can't be renamed while its agent works; after, its chats go with it", async () => {
    const asking = await sendLater("ask me", { mode: "accept-edits" });
    await eventsUntil(itemOf("confirm"));
    expect(await failure(client.run("project_rename", { name: "renamed" }))).toMatchObject({ code: "conflict", message: "game is in use: an agent is working in it; stop its chat first." });
    await client.run("chat_stop");
    await finished(asking);
    await idle();
    expect((await client.run("project_rename", { name: "renamed" })).data).toMatchObject({ root: path.join(temp, "renamed") });
    // Its chat is read from the new folder, with its agent closed (it started in the old one).
    const moved = new EngineClient({ url: engine.url, token: engine.token, cwd: path.join(temp, "renamed") });
    const { chats } = (await moved.run("chats")).data as { chats: ChatSummary[] };
    expect(chats).toMatchObject([{ project: path.join(temp, "renamed"), status: "off" }]);
    expect(texts(((await moved.run("chat_send", { text: "still here?" })).data as Turn).items).at(-1)).toBe(`agent:You said: still here?\n\n${INTERRUPTED_NOTICE}`);
  });

  test("an agent that quits is started again on the next message, resuming its session", async () => {
    const first = await send("hi");
    expect(await failure(send("crash now"))).toMatchObject({ code: "failed", message: "The fake agent crashed." });
    expect((await client.run("chats")).data).toMatchObject({ chats: [{ id: first.chat.id, status: "off" }] });
    const again = await send("back?");
    expect(texts(again.items)).toEqual(["user:back?", expect.stringMatching(/^agent:Resumed fake-\d+\.$/), "agent:You said: back?"]);
  });

  test("a chat file that can't be written ends the turn with what to do, and the chat carries on once it can", async () => {
    const first = await send("hi");
    const file = path.join(project, ".ohmygame/chats", `${first.chat.id}.jsonl`);
    const cant = `Can't write .ohmygame/chats/${first.chat.id}.jsonl: there's no permission. Check that the folder isn't read-only, then try again.`;
    chmodSync(file, 0o444);
    expect(await failure(send("kept?"))).toMatchObject({ code: "failed", message: cant });
    // Mid-reply: the reply still shows and ends, with a note that it isn't kept.
    chmodSync(file, 0o644);
    const slow = await sendLater("slow please");
    await slowReplying();
    chmodSync(file, 0o444);
    await client.run("chat_stop");
    expect((await finished(slow)).text).toContain(`${cant} This reply isn't kept.`);
    await idle();
    chmodSync(file, 0o644);
    expect(texts((await send("back?")).items)).toEqual(["user:back?", `agent:You said: back?\n\n${INTERRUPTED_NOTICE}`]);
  });

  test("an idle agent stops, and the next message resumes it", async () => {
    await engine.close();
    await start(50);
    await send("hi");
    await eventsUntil(status("off"));
    expect(texts((await send("still there?")).items)[1]).toMatch(/^agent:Resumed fake-\d+\.$/);
  });

  test("a turn that changes files ends with its changes, which undo and redo put back unless edited since", async () => {
    const file = path.join(project, "src/game.js");
    expect((await send("hello")).items.some((item) => item.kind === "changes")).toBe(false);
    const first = (await send("write src/game.js one")).items.at(-1)!;
    // With its lines, both per-file and for the summary's +1 −0.
    expect(first).toMatchObject({ kind: "changes", count: 1, files: [{ path: "src/game.js", change: "added", added: 1, removed: 0 }], added: 1, removed: 0 });
    const second = (await send("write src/game.js two")).items.at(-1)!;
    expect(second).toMatchObject({ kind: "changes", files: [{ path: "src/game.js", change: "modified", added: 1, removed: 1 }], added: 1, removed: 1 });

    // Pure move (identical SHA-256) pairs into a single renamed entry with zero line inflation, and undo/redo move both paths cleanly.
    const moved = (await send("move src/game.js src/moved.js")).items.at(-1)!;
    expect(moved).toMatchObject({ kind: "changes", count: 1, files: [{ path: "src/moved.js", from: "src/game.js", change: "renamed", bytes: { before: 3, after: 3 } }], added: 0, removed: 0 });
    expect((await client.run("chat_show", {})).text).toContain(`~ [${moved.id}] 1 file changed: src/game.js → src/moved.js`);
    expect((await client.run("chat_diff", { item: moved.id })).text).toContain("Renamed src/game.js → src/moved.js (unchanged, 3 B)");
    expect((await client.run("chat_diff", { item: moved.id, file: "src/moved.js" })).data).toMatchObject({
      files: [{ path: "src/moved.js", from: "src/game.js", change: "renamed", added: 0, removed: 0 }],
    });
    expect((await client.run("chat_undo", { item: moved.id })).text).toBe("Put back 2 files: src/game.js, src/moved.js");
    expect(existsSync(file)).toBe(true);
    expect(existsSync(path.join(project, "src/moved.js"))).toBe(false);
    await client.run("chat_redo", { item: moved.id });
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(path.join(project, "src/moved.js"), "utf8")).toBe("two");
    await client.run("chat_undo", { item: moved.id });

    // Empty files never pair as renames: deleting one empty file and creating another stay removed + added.
    writeFileSync(path.join(project, "a.txt"), "");
    const emptySwap = (await send("move a.txt b.txt")).items.at(-1)!;
    expect(emptySwap).toMatchObject({ kind: "changes", count: 2, files: [{ path: "a.txt", change: "removed" }, { path: "b.txt", change: "added" }] });
    await client.run("chat_undo", { item: emptySwap.id });
    rmSync(path.join(project, "a.txt"));

    // Binary file records binary flag and byte sizes without line counts.
    const binary = (await send("write assets/clip.mp3 \\0\\0\\0\\0")).items.at(-1)!;
    expect(binary).toMatchObject({ kind: "changes", files: [{ path: "assets/clip.mp3", change: "added", binary: true, bytes: { after: 4 } }], added: 0, removed: 0 });
    await client.run("chat_undo", { item: binary.id });

    expect((await client.run("chat_undo", { item: second.id })).text).toBe("Put back 1 file: src/game.js");
    expect(readFileSync(file, "utf8")).toBe("one");
    expect((await client.run("chat_show", {})).text).toContain(`~ [${second.id}] 1 file changed: ~src/game.js; undone`);
    expect((await client.run("chat_redo", { item: second.id })).text).toBe("Redid 1 file: src/game.js");
    expect(readFileSync(file, "utf8")).toBe("two");

    // Edited since: nothing changes until the person chooses.
    writeFileSync(file, "mine");
    expect(await failure(client.run("chat_undo", { item: second.id }))).toMatchObject({ code: "conflict", message: expect.stringContaining("This file was changed after the turn: src/game.js") });
    expect(readFileSync(file, "utf8")).toBe("mine");
    expect((await client.run("chat_undo", { item: second.id, conflicts: "keep" })).data).toMatchObject({ changed: [], kept: ["src/game.js"], item: { undone: true, kept: 1 } });
    expect(readFileSync(file, "utf8")).toBe("mine");
    await client.run("chat_undo", { item: second.id, conflicts: "overwrite" });
    expect(readFileSync(file, "utf8")).toBe("one");
    // The first turn added it, so undoing that removes it.
    await client.run("chat_undo", { item: first.id });
    expect(existsSync(file)).toBe(false);
    expect(await failure(client.run("chat_undo", { item: "1" }))).toMatchObject({ code: "not_found" });
    const removed = (await send("write src/game.js again delete ohmygame.json")).items.at(-1)!;
    expect(removed).toMatchObject({ files: [{ path: "ohmygame.json", change: "removed" }, { path: "src/game.js", change: "added" }] });

    // Older chat records refer to the same checkpoint by two independent file rows.
    if (moved.kind !== "changes") throw new Error("Expected the move's checkpoint");
    createChat(project, { id: "legacy", agent: "fake", title: "Legacy move", createdAt: moved.at });
    appendItem(project, "legacy", {
      id: "1", at: moved.at, kind: "changes", checkpoint: moved.checkpoint, count: 2,
      files: [{ path: "src/game.js", change: "removed" }, { path: "src/moved.js", change: "added" }],
    });
    expect((await client.run("chat_diff", { chat: "legacy", item: "1", file: "src/game.js" })).data).toMatchObject({
      files: [{ path: "src/game.js", change: "removed", added: 0, removed: 1 }],
    });
    expect((await client.run("chat_diff", { chat: "legacy", item: "1", file: "src/moved.js" })).data).toMatchObject({
      files: [{ path: "src/moved.js", change: "added", added: 1, removed: 0 }],
    });
  });

  test("a change past the files a list shows (MAX_FILES) is still a change to undo", async () => {
    mkdirSync(path.join(project, "assets"));
    for (let index = 0; index <= MAX_FILES; index++) writeFileSync(path.join(project, "assets", `${index}.txt`), "");
    expect((await send("write src/game.js one")).items.at(-1)).toMatchObject({ kind: "changes", files: [{ path: "src/game.js", change: "added" }] });
  }, 60_000);

  test("in a Git repository, turn checkpoints skip untracked .gitignore entries while keeping tracked files, negations, canvas files and project_files browsing", async () => {
    execFileSync("git", ["init", "-q"], { cwd: project });
    writeFileSync(path.join(project, ".gitignore"), "scratch/\n*.log\nmixed/*\n!mixed/keep.txt\n.ohmygame/\n");
    writeFileSync(path.join(project, "tracked.log"), "before");
    execFileSync("git", ["add", "-f", "tracked.log"], { cwd: project });
    mkdirSync(path.join(project, "scratch"), { recursive: true });
    writeFileSync(path.join(project, "scratch/old.txt"), "temp");

    // Untracked gitignored directories and files stay out of turn changes, while project_files still lists them for browsing.
    expect((await send("write scratch/new.txt nope")).items.some((item) => item.kind === "changes")).toBe(false);
    expect((await send("delete scratch/old.txt")).items.some((item) => item.kind === "changes")).toBe(false);
    expect((await send("write debug.log noisy")).items.some((item) => item.kind === "changes")).toBe(false);
    const listed = (await client.run("project_files", {})).data as { files: { path: string }[]; hidden: { path: string }[]; ignored?: string[] };
    expect(listed.files.map((file) => file.path)).toContain("debug.log");
    expect(listed.ignored).toEqual(expect.arrayContaining(["debug.log", "scratch"]));
    expect(listed.ignored).not.toContain(".ohmygame");
    expect(listed.hidden.map((entry) => entry.path)).toEqual(expect.arrayContaining([".git", ".ohmygame"]));
    expect((await send("write mixed/drop.txt noisy")).items.some((item) => item.kind === "changes")).toBe(false);

    // Negated paths, tracked files matching .gitignore, and OhMyGame's own canvas files stay checkpointed.
    expect((await send("write mixed/keep.txt kept")).items.at(-1)).toMatchObject({ kind: "changes", files: [{ path: "mixed/keep.txt", change: "added" }] });
    expect((await send("write tracked.log after")).items.at(-1)).toMatchObject({ kind: "changes", files: [{ path: "tracked.log", change: "modified" }] });
    expect((await send("write .ohmygame/canvas/boards/b1.json {}")).items.at(-1)).toMatchObject({ kind: "changes", files: [{ path: ".ohmygame/canvas/boards/b1.json", change: "added" }] });
  });

  test("the file history keeps every turn until cleared: cleared turns can't be undone, later ones can; files.historyDays clears it after a turn", async () => {
    const turn = async (text: string) => (await send(text)).items.at(-1) as ChatItem & { kind: "changes"; checkpoint: string };
    const checkpoint = (item: { checkpoint: string }) => path.join(project, ".ohmygame/checkpoints", `${item.checkpoint}.json`);
    /** Makes a turn's history as old as `days`. */
    const age = (item: { checkpoint: string }, days: number) => {
      const stored = JSON.parse(readFileSync(checkpoint(item), "utf8"));
      writeFileSync(checkpoint(item), JSON.stringify({ ...stored, createdAt: new Date(Date.now() - days * 86_400_000).toISOString() }));
    };
    const first = await turn("write a.txt one");
    const second = await turn("write b.txt two");
    const third = await turn("write a.txt three");
    age(first, 40);
    age(second, 35);
    expect((await client.run("file_history")).data).toMatchObject({ turns: 3, bytes: expect.any(Number), oldest: expect.any(String) });
    const preview = (await client.run("file_history", { before: "30" })).data as { clearable: { turns: number; bytes: number } };
    expect(preview.clearable).toMatchObject({ turns: 2 });
    // b.txt's "two" is only in the second turn: clearing frees it; a.txt's "one" is still the third turn's before.
    const confirm = await client.call("file_history_clear", { before: "30" });
    expect(confirm).toMatchObject({ ok: false, confirm: { text: expect.stringContaining("2 turns can no longer be undone") } });
    expect((await client.run("file_history_clear", { before: "30d" }, { yes: true })).data).toMatchObject({ turns: 2, bytes: preview.clearable.bytes });
    expect(existsSync(checkpoint(first))).toBe(false);
    expect(await failure(client.run("chat_undo", { item: second.id }))).toMatchObject({ code: "not_found", message: expect.stringContaining("no longer kept") });
    expect((await client.run("chat_undo", { item: third.id })).text).toBe("Put back 1 file: a.txt");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("one");
    expect((await client.run("chat_redo", { item: third.id })).text).toBe("Redid 1 file: a.txt");
    expect(await failure(client.run("file_history_clear", { before: "2999-01-01" }, { yes: true }))).toMatchObject({ code: "invalid_input" });
    // Not while an agent works in the project.
    const slow = await sendLater("slow please");
    // Once its reply has started: stopped before, the agent would get the message after.
    const replying = async () => ((await client.run("chat_show")).data as { items: ChatItem[] }).items.at(-1)?.kind === "agent";
    for (let tries = 0; tries < 200 && !(await replying()); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await failure(client.run("file_history_clear", { before: "1" }, { yes: true }))).toMatchObject({ code: "conflict" });
    await client.run("chat_stop");
    await finished(slow);
    // Automatically, after a turn: once a day.
    await client.run("config_set", { key: "files.historyDays", value: "30" }, { yes: true });
    age(third, 31);
    await send("hello");
    for (let tries = 0; tries < 100 && existsSync(checkpoint(third)); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(checkpoint(third))).toBe(false);
    const fourth = await turn("write c.txt four");
    age(fourth, 31);
    await send("hello again");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(checkpoint(fourth))).toBe(true);
    expect(await failure(client.run("config_set", { key: "files.historyDays", value: "3" }, { yes: true }))).toMatchObject({ code: "invalid_input" });
  });

  test("failed, aborted and read-only turns reclaim unreferenced snapshot objects without breaking concurrent turns or checkpoints", async () => {
    const objectsDir = path.join(project, ".ohmygame", "checkpoints", "objects");
    const objectCount = () =>
      existsSync(objectsDir)
        ? readdirSync(objectsDir).reduce((sum, prefix) => sum + readdirSync(path.join(objectsDir, prefix)).length, 0)
        : 0;

    writeFileSync(path.join(project, "big.bin"), "x".repeat(4096));

    // Read-only turn writes snapshot objects beforehand, produces no checkpoint, and reclaims them afterwards.
    await send("hello");
    expect(objectCount()).toBe(0);
    expect((await client.run("file_history")).data).toMatchObject({ turns: 0, bytes: 0 });

    // Crashed/failed turn also reclaims newly created snapshot objects.
    await expect(send("crash")).rejects.toThrow();
    expect(objectCount()).toBe(0);

    // Concurrent turn safety: a read-only turn finishing in chat 2 must not delete objects pinned by chat 1's active turn,
    // and once chat 1 also ends without changes the deferred cleanup reclaims them.
    const chat1 = ((await client.run("chat_start", { title: "one" })).data as ChatSummary).id;
    const chat2 = ((await client.run("chat_start", { title: "two" })).data as ChatSummary).id;
    const slow = await sendLater("slow please", { chat: chat1 });
    const replying = async () => ((await client.run("chat_show", { chat: chat1 })).data as { items: ChatItem[] }).items.at(-1)?.kind === "agent";
    for (let tries = 0; tries < 200 && !(await replying()); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(objectCount()).toBeGreaterThan(0);
    await send("hello", { chat: chat2 });
    expect(objectCount()).toBeGreaterThan(0);
    await client.run("chat_stop", { chat: chat1 });
    await finished(slow);
    expect(objectCount()).toBe(0);

    // Objects belonging to a saved checkpoint stay intact when later turns fail or change nothing; only new orphans go.
    const edit = (await send("write a.txt one", { chat: chat1 })).items.at(-1) as ChatItem & { kind: "changes"; checkpoint: string };
    const afterEdit = objectCount();
    expect(afterEdit).toBeGreaterThan(0);
    writeFileSync(path.join(project, "orphan.bin"), "orphan-bytes-only-seen-by-read-only-turn");
    await send("hello", { chat: chat2 });
    expect(objectCount()).toBe(afterEdit);
    expect((await client.run("chat_undo", { chat: chat1, item: edit.id })).text).toBe("Put back 1 file: a.txt");
    expect(existsSync(path.join(project, "a.txt"))).toBe(false);

    // Plan turns overlapping a sibling builder chat skip checkpointing in either start order so sibling edits never contaminate plan undo.
    const builderTurn = await sendLater("slow please", { chat: chat1 });
    for (let tries = 0; tries < 200 && !(await replying()); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    writeFileSync(path.join(project, "player.ts"), "export const hp = 100;\n");
    const planResult = (await client.run("chat_send", { chat: chat2, text: "plan next level", plan: true })).data as Turn;
    expect(planResult.items.some((item) => item.kind === "changes")).toBe(false);
    await client.run("chat_stop", { chat: chat1 });
    await finished(builderTurn);
    const builderItems = ((await client.run("chat_show", { chat: chat1 })).data as { items: ChatItem[] }).items;
    const builderChanges = builderItems.findLast((item) => item.kind === "changes") as (ChatItem & { kind: "changes" }) | undefined;
    expect(builderChanges?.files.map((file) => file.path)).toContain("player.ts");
    await client.run("chat_undo", { chat: chat1, item: builderChanges!.id });
    expect(existsSync(path.join(project, "player.ts"))).toBe(false);

    // Reverse order: plan turn starts first, then sibling chat mutates a file while the plan turn is still active.
    const slowPlan = await sendLater("slow plan", { chat: chat2, plan: true });
    const planReplying = async () => ((await client.run("chat_show", { chat: chat2 })).data as { items: ChatItem[] }).items.at(-1)?.kind === "agent";
    for (let tries = 0; tries < 200 && !(await planReplying()); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const siblingWrite = (await send("write enemy.ts boss", { chat: chat1 })).items.at(-1) as ChatItem & { kind: "changes" };
    expect(siblingWrite.kind).toBe("changes");
    await client.run("chat_stop", { chat: chat2 });
    await finished(slowPlan);
    const planItems = ((await client.run("chat_show", { chat: chat2 })).data as { items: ChatItem[] }).items;
    expect(planItems.some((item) => item.kind === "changes")).toBe(false);
    await client.run("chat_undo", { chat: chat1, item: siblingWrite.id });
    expect(existsSync(path.join(project, "enemy.ts"))).toBe(false);

    // Unreadable checkpoints from a newer version prevent pruning any objects.
    writeFileSync(path.join(project, ".ohmygame", "checkpoints", "future01.json"), JSON.stringify({ version: 99, createdAt: new Date().toISOString() }));
    writeFileSync(path.join(project, "kept-for-future.bin"), "keep-me");
    await send("hello", { chat: chat2 });
    expect(objectCount()).toBeGreaterThan(afterEdit);
  });

  test("checkpoint hash index persists settled stats across restarts, always re-hashes unsettled edits, and serializes concurrent object writes", async () => {
    const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
    const indexFile = path.join(project, ".ohmygame", "checkpoints", "hash-index.json");
    const aFile = path.join(project, "a.txt");
    const bFile = path.join(project, "b.txt");
    writeFileSync(aFile, "alpha-settled");
    writeFileSync(bFile, "beta-settled");

    // 1. Settled files persist to hash-index.json and avoid re-hashing after forgetProjectHashes (engine restart).
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 10_000);
    try {
      const first = await snapshot(project);
      expect(first.files["a.txt"]).toBe(sha256("alpha-settled"));
      expect(first.files["b.txt"]).toBe(sha256("beta-settled"));
      expect(existsSync(indexFile)).toBe(true);
      const saved = JSON.parse(readFileSync(indexFile, "utf8")) as {
        version: number;
        files: Record<string, { size: number; mtimeNs: string; ctimeNs: string; ino: string; sha: string }>;
      };
      expect(saved.version).toBe(1);
      expect(saved.files["a.txt"]).toMatchObject({ size: "alpha-settled".length, sha: sha256("alpha-settled") });
      expect(saved.files["a.txt"]!.mtimeNs).toMatch(/^-?[0-9]+$/);
      expect(saved.files["a.txt"]!.ctimeNs).toMatch(/^-?[0-9]+$/);
      expect(saved.files["a.txt"]!.ino).toMatch(/^[0-9]+$/);

      // Replace a.txt's cached sha with a sentinel while keeping its exact (size, mtimeNs, ctimeNs, ino):
      // after forgetProjectHashes, snapshot must reuse the persisted index instead of re-reading a.txt.
      const sentinelSha = "a".repeat(64);
      saved.files["a.txt"]!.sha = sentinelSha;
      writeFileSync(indexFile, JSON.stringify(saved));
      forgetProjectHashes(project);
      const fromIndex = await snapshot(project);
      expect(fromIndex.files["a.txt"]).toBe(sentinelSha);
      expect(fromIndex.files["b.txt"]).toBe(sha256("beta-settled"));

      // Changing any stat field (e.g. 64-bit ino string) invalidates the persisted cache entry and forces a re-hash.
      saved.files["a.txt"]!.ino = (BigInt(saved.files["a.txt"]!.ino) + 1n).toString();
      writeFileSync(indexFile, JSON.stringify(saved));
      forgetProjectHashes(project);
      const afterStatMismatch = await snapshot(project);
      expect(afterStatMismatch.files["a.txt"]).toBe(sha256("alpha-settled"));

      // Newer-version hash-index.json (version > VERSION) is treated as unreadable and never overwritten or deleted.
      const futureIndex = JSON.stringify({ version: 99, files: { "future.txt": { custom: true } } });
      writeFileSync(indexFile, futureIndex);
      forgetProjectHashes(project);
      const withFuture = await snapshot(project);
      expect(withFuture.files["a.txt"]).toBe(sha256("alpha-settled"));
      expect(readFileSync(indexFile, "utf8")).toBe(futureIndex);
      await clearHistory(project, Date.now() + 1_000);
      expect(readFileSync(indexFile, "utf8")).toBe(futureIndex);

      // Corrupt hash-index.json is ignored gracefully and healed on the next dirty snapshot.
      writeFileSync(indexFile, "{corrupt json");
      forgetProjectHashes(project);
      const healed = await snapshot(project);
      expect(healed.files["a.txt"]).toBe(sha256("alpha-settled"));
      expect(JSON.parse(readFileSync(indexFile, "utf8")).files["a.txt"].sha).toBe(sha256("alpha-settled"));

      // clearHistory removes hash-index.json along with in-memory hashes.
      await clearHistory(project, Date.now() + 1_000);
      expect(existsSync(indexFile)).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }

    // 2. Unsettled files (< 2s old) are never trusted from cache and never persisted, catching same-tick same-size edits.
    const freshFile = path.join(project, "fresh.txt");
    writeFileSync(freshFile, "aaaa");
    const freshStat = lstatSync(freshFile, { bigint: true });
    const freshNumStat = lstatSync(freshFile);
    const snap1 = await snapshot(project);
    expect(snap1.files["fresh.txt"]).toBe(sha256("aaaa"));
    if (existsSync(indexFile)) {
      expect(JSON.parse(readFileSync(indexFile, "utf8")).files["fresh.txt"]).toBeUndefined();
    }
    // Even if hash-index.json already holds fresh.txt's exact stat signature, an unsettled same-size edit is re-hashed.
    writeFileSync(
      indexFile,
      JSON.stringify({
        version: 1,
        files: {
          "fresh.txt": {
            size: Number(freshStat.size),
            mtimeNs: freshStat.mtimeNs.toString(),
            ctimeNs: freshStat.ctimeNs.toString(),
            ino: freshStat.ino.toString(),
            sha: sha256("aaaa"),
          },
        },
      }),
    );
    writeFileSync(freshFile, "bbbb");
    utimesSync(freshFile, freshNumStat.atime, freshNumStat.mtime);
    forgetProjectHashes(project);
    const snap2 = await snapshot(project);
    expect(snap2.files["fresh.txt"]).toBe(sha256("bbbb"));
    expect(snap2.files["fresh.txt"]).not.toBe(snap1.files["fresh.txt"]);
    if (existsSync(indexFile)) {
      expect(JSON.parse(readFileSync(indexFile, "utf8")).files["fresh.txt"]).toBeUndefined();
    }

    // 3. Concurrent snapshots across duplicate and distinct files serialize same-SHA writes cleanly with no .tmp leftovers.
    await clearHistory(project, Date.now() + 1_000);
    rmSync(path.join(project, ".ohmygame", "checkpoints"), { recursive: true, force: true });
    mkdirSync(path.join(project, "bulk"), { recursive: true });
    for (let i = 0; i < 40; i++) {
      // Every 4 files share the same content to exercise both in-snapshot and cross-snapshot SHA deduplication.
      writeFileSync(path.join(project, "bulk", `f${i}.txt`), `group-${i % 10}`);
    }
    forgetProjectHashes(project);
    const concurrent = await Promise.all([snapshot(project), snapshot(project), snapshot(project), snapshot(project)]);
    for (const entry of concurrent) {
      expect(entry.files).toEqual(concurrent[0]!.files);
      expect(entry.files["bulk/f0.txt"]).toBe(sha256("group-0"));
      expect(entry.files["bulk/f39.txt"]).toBe(sha256("group-9"));
    }
    const uniqueShas = new Set(Object.values(concurrent[0]!.files));
    expect(concurrent.reduce((sum, entry) => sum + entry.created, 0)).toBe(uniqueShas.size);
    const objectsRoot = path.join(project, ".ohmygame", "checkpoints", "objects");
    for (const bucket of readdirSync(objectsRoot)) {
      for (const name of readdirSync(path.join(objectsRoot, bucket))) {
        expect(name.endsWith(".tmp")).toBe(false);
      }
    }
  });

  test("going back to a message folds what came after, puts its files back and carries on from there; a branch is a new chat", async () => {
    const file = path.join(project, "src/a.txt");
    const hello = (await send("hello")).items[0]!;
    const one = (await send("write src/a.txt one")).items[0]!;
    await send("write src/a.txt two");
    expect(readFileSync(file, "utf8")).toBe("two");

    // Edited since the turn: nothing goes until the person chooses, and the message isn't sent.
    writeFileSync(file, "mine");
    expect(await failure(client.run("chat_edit", { item: one.id, text: "recall now" }))).toMatchObject({ code: "conflict", message: expect.stringContaining("src/a.txt") });
    expect(readFileSync(file, "utf8")).toBe("mine");
    const edited = (await client.run("chat_edit", { item: one.id, text: "recall now", conflicts: "overwrite" })).data as Turn;
    // Both turns' files are put back, newest first; the agent forgot them and remembers the first message.
    expect(existsSync(file)).toBe(false);
    expect(texts(edited.items)).toEqual(["rewound:", "user:recall now", "agent:I remember: hello | recall now"]);
    expect(edited.items[0]).toMatchObject({ kind: "rewound", from: one.id, edited: true });
    const shown = await client.run("chat_show");
    expect(shown.text.split("\n").slice(1)).toEqual([`You [${hello.id}]: hello`, "Fake agent: You said: hello", `  ↺ Went back to before [${one.id}] and sent the message changed; what came after is folded above`, `You [${edited.items[1]!.id}]: recall now`, "Fake agent: I remember: hello | recall now"]);
    expect((shown.data as { folded: string[] }).folded).toHaveLength(Number(edited.items[0]!.id) - Number(one.id));
    // A folded message can't be gone back to again.
    expect(await failure(client.run("chat_edit", { item: one.id }))).toMatchObject({ code: "not_found" });

    // Sent again as it was, from the first message: a new session.
    const again = (await client.run("chat_edit", { item: hello.id })).data as Turn;
    expect(again.items[0]).toMatchObject({ kind: "rewound", from: hello.id, edited: false });
    expect(texts(again.items).at(-1)).toBe("agent:You said: hello");
    const recalled = await send("recall");
    expect(texts(recalled.items).at(-1)).toBe("agent:I remember: hello | recall");

    // A branch after the first turn: a new chat whose agent has that much; this one stays.
    await client.run("chat_mode", { mode: "ask" });
    const branched = (await client.run("chat_branch", { item: again.items[1]!.id })).data as { chat: ChatSummary };
    expect(branched.chat).toMatchObject({ title: "hello (branch)", status: "off", permission: "ask" });
    expect(branched.chat.auto).toBeUndefined();
    await client.run("chat_mode", { mode: "bypass" });
    const bypassBranch = (await client.run("chat_branch", { item: again.items[1]!.id })).data as { chat: ChatSummary };
    expect(bypassBranch.chat).toMatchObject({ permission: "bypass", auto: true });
    expect(texts((await send("recall branch", { chat: branched.chat.id })).items).at(-1)).toBe("agent:I remember: hello | recall branch");
    expect((await client.run("chat_show", { chat: recalled.chat.id })).text.split("\n").at(-1)).toBe("Fake agent: I remember: hello | recall");

    // A chat with nothing noted about its turns starts a new session told what was said.
    await engine.close();
    const record = path.join(project, ".ohmygame/chats", `${branched.chat.id}.jsonl`);
    writeFileSync(record, readFileSync(record, "utf8").split("\n").filter((line) => !line.startsWith('{"turn"')).join("\n"));
    await start();
    const told = (await client.run("chat_edit", { item: "3", text: "recall told", chat: branched.chat.id })).data as Turn;
    expect(texts(told.items).at(-1)).toBe("agent:I remember: recall told (told what was said)");

    // Retrying / editing a turn reports `activeChats` in `status` while working and clears once stopped.
    const slowEdit = await client.call("chat_edit", { item: told.items[1]!.id, text: "slow please", chat: branched.chat.id }, { wait: 0 });
    expect(slowEdit).toMatchObject({ ok: true, job: { status: "running" } });
    await slowReplying();
    expect((await client.run("status")).data).toMatchObject({ activeChats: [{ chat: branched.chat.id, project, status: "working" }] });
    await client.run("chat_stop", { chat: branched.chat.id });
    await finished((slowEdit as { job: JobState }).job);
    expect(((await client.run("status")).data as { activeChats?: unknown[] }).activeChats).toBeUndefined();
  });

  test("a message set for later goes when due, waits as missed when the engine was stopped, and can be taken out", async () => {
    type Later = { id: string; text: string; at: string; missed?: boolean; afterLimit?: boolean };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const shown = async () => (await client.run("chat_show")).data as { items: ChatItem[]; later: Later[] };
    await send("hello");
    const set = await client.run("chat_later", { when: "1s", text: "later on" });
    expect(set.text).toMatch(/^Later \[l[0-9a-f]+\] at \d{4}-\d\d-\d\d \d\d:\d\d: later on \(omg chat unschedule l[0-9a-f]+ takes it out\)$/);
    expect((await client.run("chat_show")).text).toContain(`Later [${(set.data as { later: Later }).later.id}] at `);
    for (let tries = 0; tries < 100 && !texts((await shown()).items).includes("agent:You said: later on"); tries++) await sleep(50);
    expect(texts((await shown()).items).slice(-2)).toEqual(["user:later on", "agent:You said: later on"]);
    expect((await shown()).later).toEqual([]);
    // It went as a job, as `chat send` does: an update waits for it, and stopping the job stops the turn.
    expect(((await client.run("jobs_list", {})).data as { jobs: { entry: string; subject?: string }[] }).jobs).toContainEqual(expect.objectContaining({ entry: "chat_send", subject: "later on" }));

    // Without words it asks to carry on; taken out, it doesn't go.
    const out = ((await client.run("chat_later", { when: "2h" })).data as { later: Later }).later;
    expect(out).toMatchObject({ text: "Continue where you left off." });
    expect(Date.parse(out.at) - Date.now()).toBeGreaterThan(2 * 3600_000 - 5000);
    await client.run("chat_unschedule", { id: out.id });
    expect((await shown()).later).toEqual([]);
    expect(await failure(client.run("chat_unschedule", { id: out.id }))).toMatchObject({ code: "not_found" });

    // Due while the engine was stopped: missed, and not sent by itself.
    const away = ((await client.run("chat_later", { when: "1s", text: "while away" })).data as { later: Later }).later;
    await engine.close();
    await sleep(1200);
    await start();
    expect((await shown()).later).toEqual([{ ...away, missed: true }]);
    expect((await client.run("chat_show")).text).toContain(`Later [${away.id}] missed, was due`);
    await sleep(200);
    expect(texts((await shown()).items)).not.toContain("user:while away");

    // Once the usage limit resets: only when the agent said it is at one; autoContinue defaults to on, and turning it off waits.
    expect(await failure(client.run("chat_later", { when: "limit" }))).toMatchObject({ code: "invalid_input", message: expect.stringContaining("hasn't said it is at a usage limit") });
    expect(await failure(client.run("chat_later", { when: "soon" }))).toMatchObject({ code: "invalid_input" });
    await client.run("config_set", { key: "chat.autoContinue", value: "off" }, { yes: true });
    await client.run("chat_send", { text: "exhausted" }).catch(() => undefined);
    // The turn's note says it ended at the limit, and when it resets, for the page to offer going on then.
    const note = (await shown()).items.findLast((item) => item.kind === "note") as ChatItem & { kind: "note" };
    expect(note).toMatchObject({ text: "You've hit your usage limit.", about: "limit" });
    expect(Date.parse(note.resets!) - Date.now()).toBeGreaterThan(3600_000);
    expect((await shown()).later.some((item) => item.afterLimit)).toBe(false);
    const limited = ((await client.run("chat_later", { when: "limit" })).data as { later: Later }).later;
    expect(limited).toMatchObject({ afterLimit: true, text: "Continue where you left off." });
    expect(Date.parse(limited.at) - Date.now()).toBeGreaterThan(3600_000);
    expect(Date.parse(limited.at) - Date.now()).toBeLessThan(3600_000 + 60_000);

    // Unsetting chat.autoContinue restores default-on; an unrelated error with a stale 100% window is NOT misclassified as a limit.
    await client.run("config_unset", { key: "chat.autoContinue" }, { yes: true });
    await client.run("chat_send", { text: "neterr" }).catch(() => undefined);
    const afterNetErr = await shown();
    expect(afterNetErr.items.findLast((item) => item.kind === "note")).toMatchObject({ text: "Connection reset by peer (502).", about: "error" });
    expect(afterNetErr.later.some((item) => item.afterLimit)).toBe(false);

    // On an OhMyGame relay model, an agent's own exhausted subscription window never classifies turns as `about: "limit"` or schedules autoContinue.
    await client.run("chat_send", { text: "exhausted", model: "ohmygame/claude-sonnet" }).catch(() => undefined);
    const afterOwnErr = await shown();
    expect(afterOwnErr.items.findLast((item) => item.kind === "note")).toMatchObject({ text: "You've hit your usage limit.", about: "error" });
    expect(afterOwnErr.later.some((item) => item.afterLimit)).toBe(false);

    // With autoContinue on and the agent's own model, hitting a limit schedules continuation, which switching model/sending cancels.
    await client.run("chat_send", { text: "exhausted", model: "big" }).catch(() => undefined);
    expect((await shown()).later.some((item) => item.afterLimit)).toBe(true);
    await send("back with another model", { model: "small" });
    expect((await shown()).later.some((item) => item.afterLimit)).toBe(false);
  });

  test("slash control commands receive clean text without design, canvas, or handoff context and preserve designTold", async () => {
    mkdirSync(path.join(project, "docs"), { recursive: true });
    writeFileSync(path.join(project, "docs/design.md"), "# Game Design\nJump higher.\n");
    writeFileSync(path.join(project, "ohmygame.json"), JSON.stringify({ design: "docs/design.md" }));
    mkdirSync(path.join(project, ".ohmygame/canvas"), { recursive: true });
    writeFileSync(path.join(project, ".ohmygame/canvas/index.json"), JSON.stringify({ version: 1, boards: [{ id: "b1", name: "Levels", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }] }));
    writeFileSync(path.join(project, ".ohmygame/canvas/b1.json"), JSON.stringify({ version: 1, id: "b1", name: "Levels", nodes: [{ id: "n1", type: "text", title: "Note" }], edges: [] }));

    // /compact and /review stay completely clean (no design doc or canvas context appended) and leave designTold untouched.
    const compact = await send("/compact", { board: "b1", nodes: ["n1"] });
    expect(texts(compact.items).at(-1)).toBe("agent:You said: /compact");
    const review = await send("/review", { board: "b1", nodes: ["n1"] });
    expect(texts(review.items).at(-1)).toBe("agent:You said: /review");

    // The next normal message still gets the design doc note because /compact and /review didn't consume designTold.
    const normal = await send("make the jump snappy", { board: "b1", nodes: ["n1"] });
    const reply = texts(normal.items).at(-1)!;
    expect(reply).toContain('The project\'s main design document is "docs/design.md"');
    expect(reply).toContain('The person has canvas board "Levels"');
  });

  test("a time to send at: a duration (a plain number is hours), or a clock time's next turn", () => {
    const now = new Date(2026, 11, 6, 1, 0).getTime();
    const none = () => undefined;
    expect(laterTime("02:30", now, none).at).toBe(new Date(2026, 11, 6, 2, 30).getTime());
    expect(laterTime("00:30", now, none).at).toBe(new Date(2026, 11, 7, 0, 30).getTime());
    expect(laterTime("1.5", now, none).at).toBe(now + 90 * 60_000);
    expect(laterTime("30m", now, none).at).toBe(now + 30 * 60_000);
    expect(laterTime("1d", now, none).at).toBe(now + 24 * 3600_000);
    for (const wrong of ["0m", "400d", "25:00", "tomorrow"]) expect(() => laterTime(wrong, now, none)).toThrow(/isn't a time to send at/);
  });

  test("usage adds up by day in the asked time zone, model and project; a turn's time leaves out waiting for an answer", async () => {
    createChat(project, { id: "u1", agent: "fake", title: "Usage", createdAt: "2026-12-05T15:00:00Z", model: "big" });
    const spent = { input: 100, output: 10, cacheRead: 50, cacheWrite: 0 };
    const items: ChatItem[] = [
      { id: "a", at: "2026-12-05T15:00:00Z", kind: "user", text: "one" },
      { id: "b", at: "2026-12-05T15:01:00Z", kind: "confirm", title: "Pay?", always: true, answer: "yes" },
      { id: "c", at: "2026-12-05T15:31:00Z", kind: "agent", text: "done" },
      { id: "d", at: "2026-12-05T15:32:00Z", kind: "usage", usage: spent },
      { id: "e", at: "2026-12-05T17:00:00Z", kind: "user", text: "two" },
      { id: "f", at: "2026-12-05T17:05:00Z", kind: "usage", usage: { ...spent, costUsd: 0.5 }, agent: "other", model: "small" },
      // Laptop slept 2 hours during a turn: single gap clamped at 15 min.
      { id: "g", at: "2026-12-05T18:00:00Z", kind: "user", text: "three" },
      { id: "h", at: "2026-12-05T20:00:00Z", kind: "usage", usage: spent, agent: "fake", model: "sleep" },
    ];
    for (const item of items) appendItem(project, "u1", item);
    // 15:32Z and 17:05Z are the 5th in London and the 6th in Shanghai; older turns without `agent` fall back to chat.meta.agent.
    expect(usageRows([project], "Europe/London").map((row) => [row.date, row.agent, row.model, row.turns, row.durationMs, row.costUsd])).toEqual([
      ["2026-12-05", "fake", "big", 1, 2 * 60_000, 0],
      ["2026-12-05", "other", "small", 1, 5 * 60_000, 0.5],
      ["2026-12-05", "fake", "sleep", 1, 15 * 60_000, 0],
    ]);
    expect(usageRows([project], "Asia/Shanghai").map((row) => [row.date, row.project, row.agent, row.input])).toEqual([
      ["2026-12-05", project, "fake", 100],
      ["2026-12-06", project, "other", 100],
      ["2026-12-06", project, "fake", 100],
    ]);

    // Media generation ledger groups by local day, skips malformed lines, and surfaces in describeUsageRows.
    const homeDir = path.join(temp, "home");
    recordMediaUsage(homeDir, { at: "2026-12-05T15:30:00Z", project, media: "image", model: "openai/gpt-image-1", durationMs: 4200 });
    recordMediaUsage(homeDir, { at: "2026-12-05T15:40:00Z", project, media: "image", model: "openai/gpt-image-1", durationMs: 5800 });
    recordMediaUsage(homeDir, { at: "2026-12-05T17:10:00Z", project, media: "3d", model: "ohmygame/Gen-2.5-Medium", durationMs: 12000 });
    appendFileSync(path.join(homeDir, "media-usage.jsonl"), "{not-valid-json\n");
    const mediaLondon = mediaUsageRows(homeDir, "Europe/London");
    expect(mediaLondon).toEqual([
      { date: "2026-12-05", project, media: "image", model: "openai/gpt-image-1", count: 2, durationMs: 10000 },
      { date: "2026-12-05", project, media: "3d", model: "ohmygame/Gen-2.5-Medium", count: 1, durationMs: 12000 },
    ]);
    expect(mediaUsageRows(homeDir, "Asia/Shanghai").map((row) => [row.date, row.media, row.count])).toEqual([
      ["2026-12-05", "image", 2],
      ["2026-12-06", "3d", 1],
    ]);
    expect(describeUsageRows(usageRows([project], "Europe/London"), 30, "2026-12-05", { [project]: "demo" }, { fake: "Fake" }, mediaLondon)).toContain("Media: 2 images, 1 3D model.");

    // models.dev cost lookup resolves stripped/ohmygame-prefixed IDs and estimates token API value.
    expect(estimateTokenCost({ input: 500_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0 }, { input: 3, output: 15, cacheRead: 0.3 })).toBe(3.3);
    const { createServer } = await import("node:http");
    const catalog = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          anthropic: { models: { "claude-sonnet-4-5": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
        }),
      );
    });
    await new Promise<void>((resolve) => catalog.listen(0, "127.0.0.1", resolve));
    const prevUrl = process.env.OMG_MODELS_DEV_URL;
    try {
      const address = catalog.address() as { port: number };
      process.env.OMG_MODELS_DEV_URL = `http://127.0.0.1:${address.port}/api.json`;
      const costs = await lookupModelsDevCosts(["ohmygame/anthropic/claude-sonnet-4-5", "unknown-model"]);
      expect(costs).toEqual({ "ohmygame/anthropic/claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
    } finally {
      if (prevUrl === undefined) delete process.env.OMG_MODELS_DEV_URL;
      else process.env.OMG_MODELS_DEV_URL = prevUrl;
      await new Promise<void>((resolve) => catalog.close(() => resolve()));
    }
  });

  test("chats outlive the engine, a reply it cut short and messages left waiting are noted; the record skips a line cut short", async () => {
    const turn = await send("remember me");
    await sendLater("slow please");
    await slowReplying();
    await sendLater("then this");
    for (let tries = 0; tries < 100 && !((await client.run("chat_show")).data as Turn).chat.queued; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    await engine.close();
    appendFileSync(path.join(project, ".ohmygame/chats", `${turn.chat.id}.jsonl`), `${JSON.stringify({ item: { id: "50", at: new Date().toISOString(), kind: "note", text: "Gap marker." } })}\n{"item": {"id": "9", "ki`);
    await start();
    expect((await client.run("chats")).data).toMatchObject({ chats: [{ id: turn.chat.id, status: "off", title: "remember me" }] });
    const { items } = (await client.run("chat_show")).data as Turn;
    expect(texts(items).slice(-3)).toEqual([expect.stringMatching(/^agent:1\n/), 'note:OhMyGame closed during this reply; send again to carry on. Not sent before OhMyGame closed: "then this".', "note:Gap marker."]);
    const resumed = await send("and now?");
    expect(Number(resumed.items[0]!.id)).toBeGreaterThan(50);
    expect(texts(resumed.items)[1]).toMatch(/^agent:Resumed fake-\d+\.$/);
    // Reload again to confirm the resumed turn wasn't glued onto the unterminated corrupt JSONL tail.
    await engine.close();
    await start();
    const reloaded = ((await client.run("chat_show")).data as Turn).items;
    expect(texts(reloaded).slice(-3)).toEqual(["user:and now?", expect.stringMatching(/^agent:Resumed fake-\d+\.$/), "agent:You said: and now?"]);
  });

  test("stopping escalates to closing a hung agent and marks its running tool failed", async () => {
    await engine.close();
    let closed = false;
    const hungDriver = {
      name: "hung",
      title: "Hung",
      start: (_options: unknown, sink: { tool: (id: string, title: string, status: "running" | "done" | "failed") => void; exited: (error?: string) => void }) => {
        let onClose: (() => void) | undefined;
        return {
          send: () => {
            sink.tool("t1", "Long build", "running");
            return new Promise<never>(() => {});
          },
          stop: () => {},
          close: async () => {
            closed = true;
            onClose?.();
            sink.exited();
          },
          wait: () => new Promise<void>((resolve) => { onClose = resolve; }),
        };
      },
    };
    engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), previewModule(), chatModule({ drivers: { hung: hungDriver as never }, stopForceMs: 60 })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
    const job = await sendLater("build forever");
    for (let tries = 0; tries < 100; tries++) {
      const items = ((await client.run("chat_show")).data as Turn).items;
      if (items.some((item) => item.kind === "tool" && item.status === "running")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await client.run("chat_stop")).data).toMatchObject({ stopped: true });
    await finished(job);
    expect(closed).toBe(true);
    const items = ((await client.run("chat_show")).data as Turn).items;
    expect(items.find((item) => item.kind === "tool")).toMatchObject({ title: "Long build", status: "failed" });
  });

  test("without chats or agents it says what to do; previews don't serve the record", async () => {
    expect(await failure(client.run("chat_show"))).toMatchObject({ code: "not_found", next: 'omg chat send "<message>"' });
    expect(await failure(client.run("chat_start", { agent: "nobody" }))).toMatchObject({ code: "invalid_input", message: "No agent nobody; choose fake." });
    expect((await client.run("chats")).text).toBe('No chats yet. Start one with omg chat send "<message>".');

    const turn = await send("secret");
    const pictured = (await client.run("chat_send", { text: "a picture", images: [`data:image/png;base64,${Buffer.from("89504e470d0a1a0a", "hex").toString("base64")}`] })).data as { items: ChatItem[] };
    const picture = pictured.items.find((item) => item.kind === "user");
    const { data } = await client.run("preview");
    const url = (data as { url: string }).url;
    expect((await fetch(new URL(`.ohmygame/chats/${turn.chat.id}.jsonl`, url))).status).toBe(404);
    // Pictures sent in a chat are for the engine's pages only.
    expect(picture?.kind === "user" && picture.images?.length).toBe(1);
    expect((await fetch(new URL(picture?.kind === "user" ? picture.images![0]! : "", url))).status).toBe(404);
    expect((await fetch(new URL("ohmygame.json", url))).status).toBe(200);
  });

  test("producedMediaFiles attaches only newly created project media and skips reads, untouched files, and playtests", () => {
    const put = (rel: string, bytes = "png", ageMs = 0) => {
      const full = path.join(project, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, bytes);
      if (ageMs) {
        const at = new Date(Date.now() - ageMs);
        utimesSync(full, at, at);
      }
      return full;
    };
    const oldAsset = put("assets/existing.png", "png", 60_000);
    const freshMedia = put(".ohmygame/media/gen/hero.png", "png");
    const freshAsset = put("assets/boss.png", "png");
    const freshClip = put("assets/trailer.mov", "mov");
    const emptyAsset = put("assets/empty.png", "");
    const playShot = put(".ohmygame/playtest/run-1/1.png", "png");
    const browserShot = put(".ohmygame/browser/screenshot.png", "png");
    const chatUpload = put(".ohmygame/chats/c1/files/a.png", "png");
    const tmpScratch = put(".tmp/scratch.png", "png");

    const now = Date.now();
    // Read-only actions never attach media even if freshly written.
    expect(producedMediaFiles(project, { action: "read", target: freshMedia }, freshAsset, now, now)).toEqual([]);
    expect(producedMediaFiles(project, { action: "list", target: "assets" }, `${freshAsset} ${oldAsset}`, now, now)).toEqual([]);
    expect(producedMediaFiles(project, { action: "search", target: "png" }, freshAsset, now, now)).toEqual([]);

    // Commands/MCP tools skip pre-existing untouched files, empty files, playtest/browser/chats/.tmp screenshots,
    // and keep newly created assets (including .mov videos) and .ohmygame/media/ outputs.
    // A filename in tool output can exceed even Windows' extended path limit.
    const tooLong = `assets/${"x".repeat(32_768)}.png`;
    const detail = [oldAsset, tooLong, freshMedia, freshAsset, freshClip, emptyAsset, playShot, browserShot, chatUpload, tmpScratch].join("\n");
    expect(producedMediaFiles(project, { action: "command", target: "omg gen image hero" }, detail, now - 5_000, now)).toEqual([
      ".ohmygame/media/gen/hero.png",
      "assets/boss.png",
      "assets/trailer.mov",
    ]);

    // Async `omg job wait` (or a move step after a tracked file vanished) picks up media created earlier in the same turn.
    const asyncMedia = put(".ohmygame/media/gen/async.png", "png", 4_000);
    expect(producedMediaFiles(project, { action: "command", target: "ls .ohmygame/media/gen" }, asyncMedia, now - 10_000, now)).toEqual([]);
    expect(producedMediaFiles(project, { action: "command", target: "mv .ohmygame/media/gen/old.png .ohmygame/media/gen/async.png" }, asyncMedia, now - 10_000, now, true)).toEqual([
      ".ohmygame/media/gen/async.png",
    ]);
    expect(producedMediaFiles(project, { action: "command", target: "omg job wait j1" }, asyncMedia, now - 10_000, now)).toEqual([".ohmygame/media/gen/async.png"]);
    expect(producedMediaFiles(project, { action: "mcp", server: "ohmygame", name: "job_wait" }, asyncMedia, now - 10_000, now)).toEqual([".ohmygame/media/gen/async.png"]);
  });

  test("sendNow runs slash commands as their own turn, stop catches a queued handoff, missing fork sessions recover with handoff, and failed limit polls preserve live limits", async () => {
    await engine.close();
    const steered: string[] = [];
    const sent: string[] = [];
    const forksSeen: unknown[] = [];
    let releaseClose: (() => void) | undefined;
    let pauseNextClose = false;
    let inClose = false;
    let failFirstFork = true;
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const driver = (name: string, slowClose = false): AgentDriver => ({
      title: name,
      steers: true,
      plans: true,
      forks: "through",
      models: async () => [],
      limits: async () => {
        throw new Error("transient poll timeout");
      },
      start(options, sink) {
        forksSeen.push(options.fork ?? null);
        let timer: NodeJS.Timeout | undefined;
        let stopped = false;
        return {
          send(message) {
            sent.push(message.text);
            if (options.fork && failFirstFork) {
              failFirstFork = false;
              queueMicrotask(() => sink.exited("Claude Code quit (1): No conversation found with session ID: s1"));
              return;
            }
            if (message.text === "later-invalid-session") {
              sink.ended({ error: "API error: invalid session cookie from upstream tool" });
              return;
            }
            if (message.text === "hold confirm") {
              stopped = false;
              void sink.confirm({ title: "Run build?", always: false }).then((answer) => {
                if (!stopped) {
                  sink.text("t", `Confirmed(${answer})`);
                  sink.ended({});
                }
              });
              return;
            }
            if (message.text === "hold question") {
              stopped = false;
              void sink.questions([{ id: "q", question: "Pick one?", options: [{ label: "A" }], other: false }]).then((answers) => {
                if (!stopped) {
                  sink.text("t", `Answered(${JSON.stringify(answers ?? null)})`);
                  sink.ended({});
                }
              });
              return;
            }
            if (message.text === "hold async-question") {
              stopped = false;
              void sink.questions([{ id: "q", question: "Optional note?", options: [{ label: "A" }], other: false }], { async: true });
              timer = setTimeout(() => {
                if (!stopped) {
                  sink.text("t", "async-done");
                  sink.ended({});
                }
              }, 5_000);
              return;
            }
            if (message.text.startsWith("hold")) {
              stopped = false;
              timer = setTimeout(() => {
                if (!stopped) {
                  sink.text("t", "done");
                  sink.ended({});
                }
              }, 5_000);
              return;
            }
            sink.session(`${name}-s1`);
            sink.mark?.(`${name}-m1`);
            sink.limits?.([{ id: `${name}/five_hour`, usedPercent: 42, windowMinutes: 300, resetsAt }]);
            sink.text("r", `Reply(${name}): ${message.text}`);
            sink.ended({});
          },
          async steer(message, accepted) {
            if (message.text === "reject steer") return false;
            steered.push(message.text);
            accepted?.();
            if ((message.text === "steer now" || message.text === "steer async") && timer) {
              clearTimeout(timer);
              timer = undefined;
              sink.text("t", `Steered(${name}): ${message.text}`);
              sink.ended({});
            }
            return true;
          },
          stop() {
            stopped = true;
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
              sink.ended({ stopped: true });
            }
          },
          async close() {
            if (slowClose && pauseNextClose) {
              pauseNextClose = false;
              inClose = true;
              await new Promise<void>((resolve) => {
                releaseClose = resolve;
              });
              inClose = false;
            }
          },
        };
      },
    });
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), previewModule(), chatModule({ drivers: { alpha: driver("alpha", true), beta: driver("beta") } })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    // 1. Slash command queued while busy must NOT steer; sendNow stops the turn and runs `/compact` as its own turn.
    const held = await sendLater("hold first");
    for (let tries = 0; tries < 100 && !sent.includes("hold first"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const compactJob = await sendLater("/compact keep rules");
    for (let tries = 0; tries < 100 && !((await client.run("chat_show")).data as Turn).chat.queued?.length; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const nowRes = (await client.run("chat_send_now", { id: "q1" })).data as { steered: boolean };
    expect(nowRes.steered).toBe(false);
    await finished(held);
    await finished(compactJob);
    expect(steered).toEqual([]);
    expect(sent).toContain("/compact keep rules");

    // 1b. Direct `chat_send --now` steers mid-turn when supported (without stopping) and still stops for slash commands.
    const heldSteer = await sendLater("hold steer");
    for (let tries = 0; tries < 100 && !sent.includes("hold steer"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const steeredJob = await sendLater("steer now", { now: true });
    expect((await finished(heldSteer)).text).toContain("Steered(alpha): steer now");
    expect((await finished(steeredJob)).text).toContain("Steered(alpha): steer now");
    expect(steered).toEqual(["steer now"]);
    const afterSteer = ((await client.run("chat_show")).data as Turn).items;
    const steeredItem = afterSteer.find((item) => item.kind === "user" && item.steered);
    expect(steeredItem).toMatchObject({ kind: "user", text: "steer now", steered: true });
    // Editing a mid-turn steered message directly is refused so the parent turn's checkpoint isn't partially reverted.
    expect(await failure(client.run("chat_edit", { item: steeredItem!.id, text: "rewritten steer" }))).toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("steered"),
    });
    // Passing both --delivery and --now is rejected explicitly.
    expect(await failure(client.run("chat_send", { text: "conflict", now: true, delivery: "queue" }))).toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("not both"),
    });
    const heldSlash = await sendLater("hold slash");
    for (let tries = 0; tries < 100 && !sent.includes("hold slash"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const directCompact = await sendLater("/compact direct", { now: true });
    await finished(heldSlash);
    await finished(directCompact);
    expect(steered).toEqual(["steer now"]);
    expect(sent).toContain("/compact direct");

    // 1c. Explicit `delivery: "steer"` and `chat_send_now --delivery steer` NEVER stop the active turn on rejection,
    // active plan turns, blocking confirmations/questions, or queued items behind a config switch; non-blocking async
    // questions still allow steering, and explicit `interrupt` always stops while preserving inherited queued config.
    const heldReject = await sendLater("hold reject");
    for (let tries = 0; tries < 100 && !sent.includes("hold reject"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const safeRejected = await sendLater("reject steer", { delivery: "steer" });
    for (let tries = 0; tries < 100 && !((await client.run("chat_show")).data as Turn).chat.queued?.length; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const queuedAfterReject = ((await client.run("chat_show")).data as Turn).chat.queued!;
    expect(queuedAfterReject).toMatchObject([{ text: "reject steer" }]);
    const steerOnlyRes = await client.run("chat_send_now", { id: queuedAfterReject[0]!.id, delivery: "steer" });
    expect(steerOnlyRes.data).toMatchObject({ steered: false });
    expect(steerOnlyRes.text).toContain("stayed in the queue");
    expect(((await client.run("chat_show")).data as Turn).chat.status).toBe("working");
    expect(((await client.run("chat_show")).data as Turn).chat.queued).toMatchObject([{ text: "reject steer" }]);
    const forcedInterrupt = await sendLater("interrupt now", { delivery: "interrupt" });
    expect((await finished(heldReject)).text).toMatch(/— Stopped\.$/);
    expect((await finished(forcedInterrupt)).text).toContain("Reply(alpha): interrupt now");
    expect((await finished(safeRejected)).text).toContain("Reply(alpha): reject steer");

    // Active read-only plan turn refuses steering a normal message so the turn does not stay locked in plan mode.
    const heldPlan = await sendLater("hold plan", { plan: true });
    for (let tries = 0; tries < 100 && !sent.includes("hold plan"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const afterPlan = await sendLater("implement now", { delivery: "steer" });
    for (let tries = 0; tries < 100 && !((await client.run("chat_show")).data as Turn).chat.queued?.length; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const planQueuedId = ((await client.run("chat_show")).data as Turn).chat.queued![0]!.id;
    expect((await client.run("chat_send_now", { id: planQueuedId, delivery: "steer" })).data).toMatchObject({ steered: false });
    expect(((await client.run("chat_show")).data as Turn).chat.status).toBe("working");
    await client.run("chat_send_now", { id: planQueuedId, delivery: "interrupt" });
    expect((await finished(heldPlan)).text).toMatch(/— Stopped\.$/);
    expect((await finished(afterPlan)).text).toContain("Reply(alpha): implement now");

    // Queued q2 behind agent-switching q1 must NOT steer into the old running agent and keeps q1's target agent when promoted ahead of q1.
    const activeChatId = ((await client.run("chat_show")).data as Turn).chat.id;
    const heldSwitch = await sendLater("hold switch", { chat: activeChatId });
    for (let tries = 0; tries < 100 && !sent.includes("hold switch"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const qSwitch = await sendLater("switch to beta", { chat: activeChatId, agent: "beta" });
    for (let tries = 0; tries < 100 && ((await client.run("chat_show", { chat: activeChatId })).data as Turn).chat.queued?.length !== 1; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const qBehind = await sendLater("run on beta too", { chat: activeChatId });
    for (let tries = 0; tries < 100 && ((await client.run("chat_show", { chat: activeChatId })).data as Turn).chat.queued?.length !== 2; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const qBehindId = ((await client.run("chat_show", { chat: activeChatId })).data as Turn).chat.queued![1]!.id;
    expect((await client.run("chat_send_now", { chat: activeChatId, id: qBehindId, delivery: "steer" })).data).toMatchObject({ steered: false });
    expect(((await client.run("chat_show", { chat: activeChatId })).data as Turn).chat.status).toBe("working");
    await client.run("chat_send_now", { chat: activeChatId, id: qBehindId, delivery: "interrupt" });
    expect((await finished(heldSwitch)).text).toMatch(/— Stopped\.$/);
    expect((await finished(qBehind)).text).toContain("Reply(beta): run on beta too");
    expect((await finished(qSwitch)).text).toContain("Reply(beta): switch to beta");
    // Return chat to alpha for subsequent assertions in this test.
    expect((await send("back to alpha", { chat: activeChatId, agent: "alpha" })).items.at(-1)).toMatchObject({ kind: "agent", text: expect.stringContaining("Reply(alpha): back to alpha") });

    // Blocking confirm refuses steer and degrades `delivery: "steer"` safely to queue (confirm stays open).
    const heldConfirm = await sendLater("hold confirm", { mode: "ask" });
    const confirmEvents = await eventsUntil(itemOf("confirm"));
    const confirmId = (confirmEvents.findLast(itemOf("confirm"))!.data as { item: ChatItem }).item.id;
    const queuedBehindConfirm = await sendLater("after confirm", { delivery: "steer" });
    for (let tries = 0; tries < 100 && !((await client.run("chat_show")).data as Turn).chat.queued?.length; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(((await client.run("chat_show")).data as Turn).chat.status).toBe("waiting");
    await client.run("chat_answer", { question: confirmId, answer: "yes" });
    expect((await finished(heldConfirm)).text).toContain("Confirmed(yes)");
    expect((await finished(queuedBehindConfirm)).text).toContain("Reply(alpha): after confirm");

    // Blocking synchronous question refuses steer and queues safely.
    const heldQuestion = await sendLater("hold question");
    const questionEvents = await eventsUntil(itemOf("questions"));
    const questionId = (questionEvents.findLast(itemOf("questions"))!.data as { item: ChatItem }).item.id;
    const queuedBehindQuestion = await sendLater("after question", { delivery: "steer" });
    for (let tries = 0; tries < 100 && !((await client.run("chat_show")).data as Turn).chat.queued?.length; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(((await client.run("chat_show")).data as Turn).chat.status).toBe("waiting");
    await client.run("chat_answer", { question: questionId, answers: { q: ["A"] } });
    expect((await finished(heldQuestion)).text).toContain('Answered({"q":["A"]})');
    expect((await finished(queuedBehindQuestion)).text).toContain("Reply(alpha): after question");

    // Non-blocking async question still permits mid-turn `delivery: "steer"`.
    const heldAsync = await sendLater("hold async-question");
    await eventsUntil((event) => event.type === "chat.item" && (event.data as { item: ChatItem }).item.kind === "questions" && Boolean((event.data as { item: ChatItem & { async?: boolean } }).item.async));
    const steeredAsync = await sendLater("steer async", { delivery: "steer" });
    expect((await finished(heldAsync)).text).toContain("Steered(alpha): steer async");
    expect((await finished(steeredAsync)).text).toContain("Steered(alpha): steer async");

    // 2. Failed limits poll preserves live turn-reported limits instead of wiping them.
    const limits = (await client.run("chat_limits", { agent: "alpha" })).data as { agents: { limits: { id: string; usedPercent: number }[] }[] };
    expect(limits.agents[0]?.limits).toEqual([expect.objectContaining({ id: "alpha/five_hour", usedPercent: 42 })]);

    // 3. Branched chat whose native source session is missing recovers by clearing `fork` and injecting conversation handoff.
    const branched = ((await client.run("chat_branch", {})).data as { chat: ChatSummary }).chat;
    await expect(send("after branch", { chat: branched.id })).rejects.toThrow("No conversation found");
    const recovered = await send("retry after branch", { chat: branched.id });
    expect(forksSeen.at(-1)).toBeNull();
    expect(sent.at(-1)).toContain("retry after branch");
    expect(sent.at(-1)).toContain("previous agent session could not be resumed");
    expect(texts(recovered.items).at(-1)).toContain("Reply(alpha): retry after branch");

    // Once a resumed/forked session has succeeded, a later unrelated error matching `invalid session` must NOT wipe chat.meta.session.
    const branchedOk = ((await client.run("chat_branch", { chat: branched.id })).data as { chat: ChatSummary }).chat;
    const okTurn = await send("fork succeeds", { chat: branchedOk.id });
    expect(texts(okTurn.items).at(-1)).toContain("Reply(alpha): fork succeeds");
    const startsBefore = forksSeen.length;
    await expect(send("later-invalid-session", { chat: branchedOk.id })).rejects.toThrow("invalid session");
    const afterUnrelatedError = await send("still same session", { chat: branchedOk.id });
    expect(forksSeen.length).toBe(startsBefore);
    expect(sent.at(-1)).toBe("still same session");
    expect(texts(afterUnrelatedError.items).at(-1)).toContain("Reply(alpha): still same session");

    // 4. Stopping during a queued handoff (while switching agents before the next turn starts) marks the next turn to stop.
    const chat2 = ((await client.run("chat_start", { agent: "alpha" })).data as ChatSummary).id;
    const turn1 = await sendLater("hold one", { chat: chat2 });
    for (let tries = 0; tries < 100 && !sent.includes("hold one"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const turn2 = await sendLater("hold two", { chat: chat2, agent: "beta" });
    for (let tries = 0; tries < 100 && !((await client.run("chat_show", { chat: chat2 })).data as Turn).chat.queued?.length; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    // Stop turn 1 so `#next` hands off turn 2 (`chat.handoff = true`) and enters `#switchAgent` (paused in slowClose).
    pauseNextClose = true;
    await client.run("chat_stop", { chat: chat2 });
    await finished(turn1);
    for (let tries = 0; tries < 100 && !inClose; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(inClose).toBe(true);
    try {
      // Stop while turn 2 is in handoff (before turn 2 has created `chat.turn`).
      expect((await client.run("chat_stop", { chat: chat2 })).data).toMatchObject({ stopped: true });
    } finally {
      releaseClose?.();
    }
    await finished(turn2);
    const show2 = (await client.run("chat_show", { chat: chat2 })).data as Turn;
    expect(show2.items.filter((item) => item.kind === "note" && item.about === "stopped").length).toBeGreaterThanOrEqual(2);

    // 5. Legacy transcript without `turn` marks must not split a branch at a `steered: true` user item.
    createChat(project, { id: "legacysteer", agent: "alpha", title: "legacy", createdAt: "2026-12-01T00:00:00Z" });
    appendItem(project, "legacysteer", { id: "1", at: "2026-12-01T00:00:01Z", kind: "user", text: "start" });
    appendItem(project, "legacysteer", { id: "2", at: "2026-12-01T00:00:02Z", kind: "user", text: "mid steer", steered: true });
    appendItem(project, "legacysteer", { id: "3", at: "2026-12-01T00:00:03Z", kind: "agent", text: "finished both" });
    const legacyBranched = ((await client.run("chat_branch", { chat: "legacysteer", item: "1" })).data as { chat: ChatSummary }).chat;
    const legacyItems = ((await client.run("chat_show", { chat: legacyBranched.id })).data as Turn).items;
    expect(legacyItems.map((each) => each.id)).toEqual(["1", "2", "3"]);
  });

  test("reconcileMediaFiles prunes vanished paths, keeps earliest exact path, and deduplicates same-content copies preferring project assets", () => {
    const put = (rel: string, bytes: string) => {
      const full = path.join(project, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, bytes);
      return rel;
    };
    const raw = put(".ohmygame/media/ohmygame/hero-1.png", "same-image-bytes-1234");
    const saved = put("assets/hero.png", "same-image-bytes-1234");
    const sameSizeDifferent = put("assets/villain.png", "diff-image-bytes-5678");
    const uniqueMedia = put(".ohmygame/media/ohmygame/solo.png", "solo-bytes");
    const cache = new Map<string, string>();
    const kept = reconcileMediaFiles(
      project,
      [
        { id: "1", files: [raw, "assets/deleted.png", "assets/invalid\0name.png", uniqueMedia] },
        { id: "2", files: [saved, uniqueMedia, sameSizeDifferent] },
      ],
      cache,
    );
    expect(kept.get("1")).toEqual([uniqueMedia]);
    expect(kept.get("2")).toEqual([saved, sameSizeDifferent]);
  });

  test("chat media streams live on job completion, collapses --save-as and mv/rm duplicates, and filters deleted files on chat_show", async () => {
    await engine.close();
    const put = (rel: string, bytes: string, ageMs = 0) => {
      const full = path.join(project, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, bytes);
      if (ageMs) {
        const at = new Date(Date.now() - ageMs);
        utimesSync(full, at, at);
      }
      return full;
    };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const drawModule = () => ({ catalog }: { catalog: { register: (...entries: ReturnType<typeof defineEntry>[]) => void } }) => {
      catalog.register(
        defineEntry({
          name: "gen_image",
          command: ["gen", "image"],
          summary: "Test a generation job",
          risk: "read",
          scope: "project",
          input: Type.Object({ kind: Type.String() }),
          async run({ kind }) {
            if (kind !== "immediate") await pending;
            if (kind === "success") return { text: "Made a ship", files: [put("assets/ship.png", "ship")] };
            const error = new EngineError("failed", "openai_error");
            error.provider = { model: "test-image", httpStatus: 404 };
            throw error;
          },
        }),
        defineEntry({
          name: "test_draw",
          command: ["test", "draw"],
          summary: "Test media generator",
          risk: "read",
          scope: "project",
          input: Type.Object({ kind: Type.String() }),
          async run(input) {
            if (input.kind === "batch-one") {
              const file = put(".ohmygame/media/ohmygame/m1.png", "monster-1-bytes");
              const shot = put(".ohmygame/playtest/run-1/ignore.png", "playtest-shot");
              return { text: `Made ${file}`, files: [file, shot] };
            }
            if (input.kind === "save-as") {
              const raw = put(".ohmygame/media/ohmygame/hero-raw.png", "hero-identical-bytes");
              const copy = put("assets/hero.png", "hero-identical-bytes");
              return { text: `Made ${raw}\nCopied to ${copy}`, files: [raw, copy] };
            }
            const raw = put(".ohmygame/media/ohmygame/temp.png", "temp-to-delete-bytes");
            return { text: `Made ${raw}`, files: [raw] };
          },
        }),
      );
      return { stop: async () => {} };
    };

    let sinkRef: Parameters<AgentDriver["start"]>[1] | undefined;
    let chatIdFromEnv = "";
    const driver: AgentDriver = {
      title: "MediaAgent",
      models: async () => [],
      start(options, sink) {
        sinkRef = sink;
        chatIdFromEnv = options.env.OMG_CHAT ?? "";
        return {
          send({ text }) {
            // Leave turn running until test drives tool steps and HTTP calls directly.
            if (text !== "generate monsters") return;
            sink.tool("wait-1", "Ran omg job wait j1 j2", "running", undefined, { action: "command", target: "omg job wait j1 j2" });
          },
          stop() {},
          async close() {},
        };
      },
    };

    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), drawModule(), chatModule({ drivers: { media: driver }, idleMs: 60_000, laterTickMs: 50 })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const seenItems: ChatItem[] = [];
    const controller = new AbortController();
    const reading = (async () => {
      for await (const event of client.events({ signal: controller.signal })) {
        if (event.type === "chat.item") seenItems.push((event.data as { item: ChatItem }).item);
      }
    })();

    const chat = ((await client.run("chat_start", { agent: "media" })).data as ChatSummary).id;
    const callAsChat = async (kind: string) => {
      const response = await fetch(`${engine.url}/v1/call/test_draw?wait=5`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${engine.token}`,
          "content-type": "application/json",
          [CWD_HEADER]: encodeURIComponent(project),
          [CHAT_HEADER]: chatIdFromEnv || chat,
        },
        body: JSON.stringify({ kind }),
      });
      expect(response.status).toBe(200);
    };

    const sendPromise = client.run("chat_send", { chat, text: "generate monsters" });
    for (let tries = 0; tries < 100 && !seenItems.some((item) => item.kind === "tool" && item.status === "running"); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const waitToolId = seenItems.find((item) => item.kind === "tool" && item.status === "running")!.id;

    // 1. Live push: job 1 finishes while `omg job wait` is still running; playtest shot is ignored.
    await callAsChat("batch-one");
    for (let tries = 0; tries < 100 && !seenItems.some((item) => item.id === waitToolId && item.kind === "tool" && item.files?.includes(".ohmygame/media/ohmygame/m1.png")); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const liveAfterFirst = seenItems.findLast((item) => item.id === waitToolId)!;
    expect(liveAfterFirst.kind === "tool" && liveAfterFirst.status).toBe("running");
    expect(liveAfterFirst.kind === "tool" && liveAfterFirst.files).toEqual([".ohmygame/media/ohmygame/m1.png"]);

    // 2. --save-as returns both raw + copy with identical bytes -> collapsed immediately to `assets/hero.png`.
    await callAsChat("save-as");
    for (let tries = 0; tries < 100 && !seenItems.some((item) => item.id === waitToolId && item.kind === "tool" && item.files?.includes("assets/hero.png")); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const liveAfterSaveAs = seenItems.findLast((item) => item.id === waitToolId)!;
    expect(liveAfterSaveAs.kind === "tool" && liveAfterSaveAs.files).toEqual([".ohmygame/media/ohmygame/m1.png", "assets/hero.png"]);

    // 3. Another raw temp file arrives live, then `omg job wait` finishes.
    await callAsChat("temp");
    for (let tries = 0; tries < 100 && !seenItems.some((item) => item.id === waitToolId && item.kind === "tool" && item.files?.includes(".ohmygame/media/ohmygame/temp.png")); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sinkRef!.tool("wait-1", "Ran omg job wait j1 j2", "done", ".ohmygame/media/ohmygame/m1.png\nassets/hero.png\n.ohmygame/media/ohmygame/temp.png", { action: "command", target: "omg job wait j1 j2" });

    // 4. Subsequent `mv` step moves m1.png -> assets/monster1.png and deletes temp.png.
    sinkRef!.tool("move-1", "Ran mv", "running", undefined, { action: "command", target: "mv .ohmygame/media/ohmygame/m1.png assets/monster1.png" });
    mkdirSync(path.join(project, "assets"), { recursive: true });
    renameSync(path.join(project, ".ohmygame/media/ohmygame/m1.png"), path.join(project, "assets/monster1.png"));
    rmSync(path.join(project, ".ohmygame/media/ohmygame/temp.png"));
    sinkRef!.tool("move-1", "Ran mv", "done", "moved to assets/monster1.png", { action: "command", target: "mv .ohmygame/media/ohmygame/m1.png assets/monster1.png" });
    sinkRef!.ended({});
    await sendPromise;

    // Wait-1 should have dropped both vanished paths (m1.png & temp.png), keeping only assets/hero.png; move-1 has assets/monster1.png.
    const afterTurn = (await client.run("chat_show", { chat })).data as Turn;
    const toolsAfterTurn = afterTurn.items.filter((item): item is ChatItem & { kind: "tool" } => item.kind === "tool");
    expect(toolsAfterTurn.find((item) => item.id === waitToolId)?.files).toEqual(["assets/hero.png"]);
    expect(toolsAfterTurn.find((item) => item.id !== waitToolId)?.files).toEqual(["assets/monster1.png"]);

    // 5. Deleting a file after the turn hides it on `chat_show` without destroying JSONL; restoring brings it back.
    rmSync(path.join(project, "assets/monster1.png"));
    const afterDelete = (await client.run("chat_show", { chat })).data as Turn;
    expect(afterDelete.items.filter((item): item is ChatItem & { kind: "tool" } => item.kind === "tool").flatMap((item) => item.files ?? [])).toEqual(["assets/hero.png"]);
    put("assets/monster1.png", "monster-1-bytes");
    const afterRestore = (await client.run("chat_show", { chat })).data as Turn;
    expect(afterRestore.items.filter((item): item is ChatItem & { kind: "tool" } => item.kind === "tool").flatMap((item) => item.files ?? [])).toEqual(["assets/hero.png", "assets/monster1.png"]);

    // A successful shell pipeline can carry a failed generation. Results follow the job, not the last command.
    const second = client.run("chat_send", { chat, text: "generate more" });
    await vi.waitFor(() => expect(seenItems.filter((item) => item.kind === "user")).toHaveLength(2));
    const generate = async (kind: string) => {
      const response = await fetch(`${engine.url}/v1/call/gen_image?wait=${kind === "immediate" ? 5 : 0}`, {
        method: "POST",
        headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", [CWD_HEADER]: encodeURIComponent(project), [CHAT_HEADER]: chat },
        body: JSON.stringify({ kind }),
      });
      const { job, error } = await response.json() as { job?: JobState; error?: { message: string; jobId: string } };
      const detail = job ? `Running as job ${job.id}` : JSON.stringify(error);
      sinkRef!.tool(kind, kind, "done", detail, { action: "command", target: `omg gen image ${kind} 2>&1 | tail -3` });
      return job?.id;
    };
    // Concurrent non-linked media must not leak onto a failed generation step.
    await fetch(`${engine.url}/v1/call/test_draw`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", [CWD_HEADER]: encodeURIComponent(project), [CHAT_HEADER]: chat },
      body: JSON.stringify({ file: "assets/other.png" }),
    });
    await generate("immediate");
    const success = await generate("success");
    const failed = await generate("async");
    const generations = async () => ((await client.run("chat_show", { chat })).data as Turn).items.filter((item) => item.kind === "tool" && item.generation);
    const genList = await generations();
    expect(genList.map((item) => item.kind === "tool" && item.status)).toEqual(["failed", "running", "running"]);
    expect(genList[0]?.kind === "tool" ? genList[0].files : undefined).toBeUndefined();
    sinkRef!.ended({});
    await second;
    const third = client.run("chat_send", { chat, text: "continue" });
    await vi.waitFor(() => expect(seenItems.filter((item) => item.kind === "user")).toHaveLength(3));
    finish();
    await vi.waitFor(async () => expect(await generations()).toMatchObject([
      { status: "failed", detail: "openai_error", generation: { error: { provider: { httpStatus: 404 } } } },
      { status: "done", files: ["assets/ship.png"], generation: { jobId: success } },
      { status: "failed", detail: "openai_error", generation: { jobId: failed, error: { code: "failed" } } },
    ]));
    sinkRef!.ended({});
    const nextTurn = (await third).data as Turn;
    expect(nextTurn.items.filter((item) => item.kind === "tool" && (item.generation || item.files?.length))).toEqual([]);

    controller.abort();
    await reading.catch(() => {});
  });

  test("readChat/listChats cache hits avoid reparsing, isolate mutations, handle incremental appends, rewrites, unterminated lines, and deleteChat cleanup", () => {
    const id = "cache01";
    const record = path.join(project, ".ohmygame", "chats", `${id}.jsonl`);
    createChat(project, {
      id,
      agent: "fake",
      title: "Cache initial",
      createdAt: "2026-01-01T00:00:00.000Z",
      allowed: ["write:notes.txt"],
      others: { codex: { session: "s-old", seen: "1" } },
    });
    appendItem(project, id, { id: "1", at: "2026-01-01T00:00:01.000Z", kind: "user", text: "你好 🎮" });
    appendTurn(project, id, { item: "1", session: "s1", mark: "m1" });

    // Cold read populates cache.
    const first = readChat(project, id)!;
    expect(first.meta).toMatchObject({ id, agent: "fake", title: "Cache initial", allowed: ["write:notes.txt"] });
    expect(first.items).toEqual([{ id: "1", at: "2026-01-01T00:00:01.000Z", kind: "user", text: "你好 🎮" }]);
    expect(first.turns.get("1")).toEqual({ item: "1", session: "s1", mark: "m1" });
    expect(first.updatedAt).toBe("2026-01-01T00:00:01.000Z");

    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      // Cache hit: repeated readChat and listChats do 0 JSON.parse calls.
      const second = readChat(project, id)!;
      const listed = listChats(project);
      expect(parseSpy).toHaveBeenCalledTimes(0);
      expect(second).toEqual(first);
      expect(listed.map((chat) => chat.meta.id)).toEqual([id]);

      // Returned snapshots must not share mutable references (even nested) with cached state.
      second.meta.title = "MUTATED";
      second.meta.allowed?.push("hack");
      if (second.meta.others) {
        second.meta.others.codex!.session = "mutated-session";
        second.meta.others.extra = { session: "bad", seen: "9" };
      }
      if (second.items[0]?.kind === "user") second.items[0].text = "MUTATED ITEM";
      second.items.push({ id: "999", at: "2026-01-01T00:09:00.000Z", kind: "note", text: "injected" });
      second.turns.get("1")!.mark = "mutated-mark";
      second.turns.set("999", { item: "999", session: "bad" });

      const third = readChat(project, id)!;
      expect(parseSpy).toHaveBeenCalledTimes(0);
      expect(third.meta.title).toBe("Cache initial");
      expect(third.meta.allowed).toEqual(["write:notes.txt"]);
      expect(third.meta.others).toEqual({ codex: { session: "s-old", seen: "1" } });
      expect(third.items).toEqual([{ id: "1", at: "2026-01-01T00:00:01.000Z", kind: "user", text: "你好 🎮" }]);
      expect(third.turns.size).toBe(1);
      expect(third.turns.get("1")).toEqual({ item: "1", session: "s1", mark: "m1" });

      // forgetProjectChats evicts cached transcripts for the project so the next read reparses from disk.
      forgetProjectChats(project);
      expect(readChat(project, id)?.meta.title).toBe("Cache initial");
      expect(parseSpy).toHaveBeenCalledTimes(3);
      parseSpy.mockClear();

      // Incremental append: appendMeta, appendItem (UTF-8/emoji), appendTurn parse ONLY the 3 new lines.
      appendMeta(project, id, { title: "Updated title", model: "model-2" });
      appendItem(project, id, { id: "2", at: "2026-01-01T00:00:02.000Z", kind: "agent", text: "中文回复 🚀" });
      appendTurn(project, id, { item: "1", session: "s1", mark: "m2" });

      const afterAppend = readChat(project, id)!;
      expect(parseSpy).toHaveBeenCalledTimes(3);
      expect(afterAppend.meta).toMatchObject({ title: "Updated title", model: "model-2" });
      expect(afterAppend.items).toEqual([
        { id: "1", at: "2026-01-01T00:00:01.000Z", kind: "user", text: "你好 🎮" },
        { id: "2", at: "2026-01-01T00:00:02.000Z", kind: "agent", text: "中文回复 🚀" },
      ]);
      expect(afterAppend.turns.get("1")).toEqual({ item: "1", session: "s1", mark: "m2" });
      expect(afterAppend.updatedAt).toBe("2026-01-01T00:00:02.000Z");

      // Replacing an earlier item id parses only 1 line and keeps updatedAt on the last inserted item.
      parseSpy.mockClear();
      appendItem(project, id, { id: "1", at: "2026-01-01T00:00:05.000Z", kind: "user", text: "你好更新 🎮" });
      const afterReplace = readChat(project, id)!;
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(afterReplace.items[0]).toMatchObject({ id: "1", text: "你好更新 🎮" });
      expect(afterReplace.updatedAt).toBe("2026-01-01T00:00:02.000Z");

      // Usage rows also observe incremental appends and hit cache on repeat reads.
      parseSpy.mockClear();
      appendItem(project, id, {
        id: "3",
        at: "2026-01-02T12:00:00.000Z",
        kind: "usage",
        agent: "fake",
        model: "model-2",
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
      });
      const rows1 = usageRows([project], "UTC");
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(rows1).toMatchObject([{ date: "2026-01-02", input: 100, output: 20, turns: 1 }]);
      parseSpy.mockClear();
      expect(usageRows([project], "UTC")).toEqual(rows1);
      expect(parseSpy).toHaveBeenCalledTimes(0);

      // Truncated rewrite invalidates cache and reparses cleanly.
      const shortMeta = { version: 1, id, agent: "fake", title: "Short", createdAt: "2026-01-01T00:00:00.000Z" };
      writeFileSync(record, `${JSON.stringify({ meta: shortMeta })}\n`);
      const afterTruncate = readChat(project, id)!;
      expect(afterTruncate.meta.title).toBe("Short");
      expect(afterTruncate.items).toEqual([]);
      expect(afterTruncate.turns.size).toBe(0);

      // In-place longer rewrite on the SAME inode (tail mismatch) falls back to cold read and reparses cleanly.
      const longerMeta = { version: 1, id, agent: "fake", title: "Rewritten in place with a much longer title than before", createdAt: "2026-01-01T00:00:00.000Z" };
      writeFileSync(record, `${JSON.stringify({ meta: longerMeta })}\n`);
      expect(readChat(project, id)?.meta.title).toBe("Rewritten in place with a much longer title than before");

      // Same-size rewrite with bumped mtime invalidates cache and reparses cleanly.
      const sameLenMeta = { version: 1, id, agent: "fake", title: "REWRITTEN IN PLACE WITH A MUCH LONGER TITLE THAN BEFORE", createdAt: "2026-01-01T00:00:00.000Z" };
      writeFileSync(record, `${JSON.stringify({ meta: sameLenMeta })}\n`);
      const bumped = new Date(Date.now() + 5_000);
      utimesSync(record, bumped, bumped);
      expect(readChat(project, id)?.meta.title).toBe("REWRITTEN IN PLACE WITH A MUCH LONGER TITLE THAN BEFORE");

      // Unterminated valid trailing line: repaired with newline, parsed once, and future appends stay incremental.
      appendFileSync(record, JSON.stringify({ item: { id: "10", at: "2026-01-01T00:01:00.000Z", kind: "user", text: "no newline" } }));
      const afterUnterminated = readChat(project, id)!;
      expect(afterUnterminated.items.at(-1)).toMatchObject({ id: "10", text: "no newline" });
      expect(readFileSync(record, "utf8").endsWith("\n")).toBe(true);
      parseSpy.mockClear();
      appendItem(project, id, { id: "11", at: "2026-01-01T00:01:01.000Z", kind: "agent", text: "cleanly separated" });
      const afterNext = readChat(project, id)!;
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(afterNext.items.map((item) => item.id)).toEqual(["10", "11"]);

      // Unterminated torn/corrupt trailing line: skipped and repaired so subsequent appends are not glued onto it.
      appendFileSync(record, '{"item":{"id":"99","text":"cut-mid-write');
      expect(readChat(project, id)?.items.map((item) => item.id)).toEqual(["10", "11"]);
      expect(readFileSync(record, "utf8").endsWith("\n")).toBe(true);
      appendItem(project, id, { id: "12", at: "2026-01-01T00:01:02.000Z", kind: "note", text: "after torn tail" });
      expect(readChat(project, id)?.items.map((item) => item.id)).toEqual(["10", "11", "12"]);

      // Read-only file with an unterminated trailing line: returns valid trailing item without caching stale sig.
      if (process.platform !== "win32") {
        appendFileSync(record, JSON.stringify({ item: { id: "13", at: "2026-01-01T00:01:03.000Z", kind: "note", text: "readonly tail" } }));
        chmodSync(record, 0o444);
        try {
          expect(readChat(project, id)?.items.map((item) => item.id)).toEqual(["10", "11", "12", "13"]);
          expect(readChat(project, id)?.items.map((item) => item.id)).toEqual(["10", "11", "12", "13"]);
        } finally {
          chmodSync(record, 0o644);
        }
        // Once writable again, readChat repairs the newline and subsequent reads hit the cache.
        expect(readChat(project, id)?.items.map((item) => item.id)).toEqual(["10", "11", "12", "13"]);
        parseSpy.mockClear();
        expect(readChat(project, id)?.items.map((item) => item.id)).toEqual(["10", "11", "12", "13"]);
        expect(parseSpy).toHaveBeenCalledTimes(0);
      }

      // deleteChat evicts cache cleanly and recreating the same id reads fresh state.
      deleteChat(project, id);
      expect(readChat(project, id)).toBeUndefined();
      expect(listChats(project).some((chat) => chat.meta.id === id)).toBe(false);
      createChat(project, { id, agent: "fake", title: "Recreated", createdAt: "2026-01-03T00:00:00.000Z" });
      const recreated = readChat(project, id)!;
      expect(recreated.meta.title).toBe("Recreated");
      expect(recreated.items).toEqual([]);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test("strips leaked <thinking> and <thought> tags across streamed chunks, persisted text, plans, and ai_answer while preserving fenced code blocks", async () => {
    // 1. Unit invariance: arbitrary 1-char chunking matches stripThinking() identically across edge cases.
    const stream = (raw: string, step = 1) => {
      const stripper = new ThinkingStripper();
      let out = "";
      for (let i = 0; i < raw.length; i += step) out += stripper.push(raw.slice(i, i + step));
      return out + stripper.flush();
    };
    const cases: [string, string][] = [
      ["<thinking>secret</thinking>Answer", "Answer"],
      ["  <THINKING>a</thinking>\n\n<Thought>b</thought>\nFinal", "Final"],
      ["Hello\n<thinking>mid thought</thinking>\nWorld", "Hello\nWorld"],
      ["<thinking>only thought</thinking>\n\n", ""],
      ["Use <thinking> as an XML tag", "Use <thinking> as an XML tag"],
      ["```xml\n<thinking>inside fence</thinking>\n```\n<thinking>leaked</thinking>\nDone", "```xml\n<thinking>inside fence</thinking>\n```\nDone"],
      ["~~~\r\n<thought>tilde fence</thought>\r\n~~~\r\n<thought>gone</thought>\r\nOk", "~~~\r\n<thought>tilde fence</thought>\r\n~~~\r\nOk"],
      ["<thinking>pre</thinking>\n```html\n<thinking>kept</thinking>\n```", "```html\n<thinking>kept</thinking>\n```"],
      ["Use <this> value and <<thinking>gone</thinking>ok", "Use <this> value and <ok"],
      // Inline backtick code spans protect `<thinking>` / `</thinking>` at line start and mid-line.
      ["Use `<thinking>` and `</thinking>` in prose", "Use `<thinking>` and `</thinking>` in prose"],
      ["`<thinking>kept</thinking>`", "`<thinking>kept</thinking>`"],
      ["``<thinking>kept</thinking>``<thinking>leaked</thinking>ok", "``<thinking>kept</thinking>``ok"],
      ["  `<thinking>indented</thinking>` then <thought>gone</thought>ok", "  `<thinking>indented</thinking>` then ok"],
      // Non-fence lines after a stripped block reset `#skipLeadingNewlines` so following blank lines stay intact.
      ["Hello\n<thinking>x</thinking>``\n\nWorld", "Hello\n``\n\nWorld"],
      // A blank line closes an unclosed inline backtick span so later thinking tags are still stripped.
      ["Hello\n``\n\n<thinking>leaked</thinking>World", "Hello\n``\n\nWorld"],
      // Trailing `\r` whitespace after leading thinking is discarded on flush; plain `\r` whitespace stays intact.
      ["<thinking>only</thinking>  \r", ""],
      ["  \r", "  \r"],
    ];
    for (const [input, expected] of cases) {
      expect(stripThinking(input)).toBe(expected);
      expect(stream(input, 1)).toBe(expected);
      expect(stream(input, 4)).toBe(expected);
    }

    // Unclosed `<thinking>` exceeding MAX_THINK_BUFFER flushes raw text mid-stream without wedging.
    const oversizeBody = "a".repeat(MAX_THINK_BUFFER + 10);
    const oversizeInput = `<thinking>${oversizeBody}`;
    const capStripper = new ThinkingStripper();
    const pushed = capStripper.push(oversizeInput);
    expect(pushed).toBe(oversizeInput);
    expect(capStripper.push(" tail")).toBe(" tail");
    expect(capStripper.flush()).toBe("");
    expect(stripThinking(oversizeInput)).toBe(oversizeInput);
    expect(stream(oversizeInput, 1024)).toBe(oversizeInput);

    // 2. Live chat relay & ai_answer strip leaked thinking before SSE deltas, JSONL persistence, and plans.
    await engine.close();
    const leaky: AgentDriver = {
      title: "Leaky",
      plans: true,
      models: async () => [],
      answer: async () => "<thought>private chain</thought>\nShort answer",
      start(_options, sink) {
        return {
          send({ text, plan }) {
            if (plan) {
              sink.plan?.("p1", "<thinking>drafting</thinking>\n# Real Plan\n1. Ship");
              sink.ended({});
              return;
            }
            if (text === "only-think") {
              sink.text("m0", "<thinking>all private</thinking>");
              sink.ended({});
              return;
            }
            if (text === "only-newlines") {
              sink.text("m-nl", "\n\n\n");
              sink.ended({ usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 20 } });
              return;
            }
            if (text === "only-nbsp") {
              sink.text("m-nbsp", "\u00A0");
              sink.ended({});
              return;
            }
            if (text === "nbsp-then-text") {
              sink.text("m-mixed", "\u00A0");
              sink.text("m-mixed", "Kept\n\n");
              sink.ended({});
              return;
            }
            if (text === "ws-then-error") {
              sink.text("m-err", "\n\n");
              sink.ended({ error: "boom" });
              return;
            }
            for (const chunk of ["<thi", "nking>hid", "den</thi", "nking>\n\nVisible\n```xml\n<thin", "king>kept</thinking>\n```"]) {
              sink.text("m1", chunk);
            }
            sink.ended({});
          },
          stop() {},
          async close() {},
        };
      },
    };
    engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), chatModule({ drivers: { leaky }, idleMs: 60_000 })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const deltas: string[] = [];
    const agentItems: Extract<ChatItem, { kind: "agent" }>[] = [];
    const controller = new AbortController();
    const reading = (async () => {
      for await (const event of client.events({ signal: controller.signal })) {
        if (event.type === "chat.delta") deltas.push((event.data as { text: string }).text);
        if (event.type === "chat.item") {
          const item = (event.data as { item: ChatItem }).item;
          if (item.kind === "agent") agentItems.push(item);
        }
      }
    })();

    const turn = (await client.run("chat_send", { text: "go" })).data as Turn;
    const expectedText = "Visible\n```xml\n<thinking>kept</thinking>\n```";
    expect(turn.items.find((item) => item.kind === "agent")).toMatchObject({ text: expectedText });
    expect(deltas.join("")).toBe(expectedText);
    const jsonl = readFileSync(path.join(project, ".ohmygame/chats", `${turn.chat.id}.jsonl`), "utf8");
    expect(jsonl).not.toContain("hidden");
    expect(jsonl).toContain("<thinking>kept</thinking>");

    const emptyTurn = (await client.run("chat_send", { chat: turn.chat.id, text: "only-think" })).data as Turn;
    expect(emptyTurn.items.filter((item) => item.kind === "agent")).toEqual([]);

    const newlineTurn = (await client.run("chat_send", { chat: turn.chat.id, text: "only-newlines" })).data as Turn;
    expect(newlineTurn.items.filter((item) => item.kind === "agent")).toEqual([]);
    expect(newlineTurn.items.some((item) => item.kind === "note" && item.about === "stopped")).toBe(false);
    expect(newlineTurn.items.find((item) => item.kind === "usage")).toMatchObject({ usage: { input: 10, output: 20 } });

    const nbspTurn = (await client.run("chat_send", { chat: turn.chat.id, text: "only-nbsp" })).data as Turn;
    expect(nbspTurn.items.filter((item) => item.kind === "agent")).toEqual([]);

    const mixedTurn = (await client.run("chat_send", { chat: turn.chat.id, text: "nbsp-then-text" })).data as Turn;
    expect(mixedTurn.items.find((item) => item.kind === "agent")).toMatchObject({ text: "\u00A0Kept\n\n" });

    // Wait for the ordered SSE event of `mixedTurn` to prove earlier blank turns emitted no agent items over SSE either.
    await vi.waitFor(() => {
      expect(agentItems.some((item) => item.text === "\u00A0Kept\n\n")).toBe(true);
    });
    expect(new Set(agentItems.map((item) => item.id)).size).toBe(2);
    const storedItems = readFileSync(path.join(project, ".ohmygame/chats", `${turn.chat.id}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { item?: ChatItem })
      .flatMap((row) => (row.item?.kind === "agent" ? [row.item] : []));
    expect(storedItems.map((item) => item.text)).toEqual([expectedText, "\u00A0Kept\n\n"]);

    await expect(client.run("chat_send", { chat: turn.chat.id, text: "ws-then-error" })).rejects.toThrow("boom");

    const planTurn = (await client.run("chat_send", { chat: turn.chat.id, text: "plan", plan: true })).data as Turn;
    expect(planTurn.items.find((item) => item.kind === "plan")).toMatchObject({ text: "# Real Plan\n1. Ship" });

    const answered = await client.run("ai_answer", { prompt: "hi" });
    expect(answered.text).toBe("Short answer");

    controller.abort();
    await reading.catch(() => {});
  });

  test("transient retrying notices stream over SSE, clear on recovery, and never persist to .jsonl", async () => {
    await engine.close();
    const retryDriver: AgentDriver = {
      title: "Retry",
      models: async () => [],
      start(_options, sink) {
        return {
          send() {
            sink.retrying?.("retry-1", "Attempt 1/3: 429");
            sink.retrying?.("retry-1", "Attempt 2/3: 429");
            sink.text("reply-1", "Recovered cleanly.");
            sink.ended({});
          },
          stop() {},
          async close() {},
        };
      },
    };
    engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), chatModule({ drivers: { retry: retryDriver }, idleMs: 60_000 })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const retryEvents: ChatItem[] = [];
    const controller = new AbortController();
    const reading = (async () => {
      for await (const event of client.events({ signal: controller.signal })) {
        if (event.type === "chat.item") {
          const item = (event.data as { item: ChatItem }).item;
          if (item.kind === "note" && item.about === "retrying") retryEvents.push(item);
        }
      }
    })();

    const turn = (await client.run("chat_send", { text: "try" })).data as Turn;
    await vi.waitFor(() => expect(retryEvents.length).toBeGreaterThanOrEqual(3));
    expect(retryEvents.map((item) => (item.kind === "note" ? item.text : ""))).toEqual(["Attempt 1/3: 429", "Attempt 2/3: 429", ""]);
    expect(new Set(retryEvents.map((item) => item.id)).size).toBe(1);
    expect(turn.items.filter((item) => item.kind === "note")).toEqual([]);
    const shown = (await client.run("chat_show", { chat: turn.chat.id })).data as { items: ChatItem[] };
    expect(shown.items.filter((item) => item.kind === "note")).toEqual([]);
    const raw = readFileSync(path.join(project, ".ohmygame/chats", `${turn.chat.id}.jsonl`), "utf8");
    expect(raw).not.toContain("retrying");
    expect(raw).not.toContain("Attempt 1/3");

    controller.abort();
    await reading.catch(() => {});
  });

  test("chat_edit respects optional plan, model, effort, and speed overrides while defaulting omitted plan to the original message", async () => {
    await engine.close();
    const received: Array<{ text: string; plan?: boolean; model?: string; effort?: string; speed?: string }> = [];
    const driver: AgentDriver = {
      title: "Planner",
      plans: true,
      models: async () => [
        { id: "m1", title: "Model One", default: true, efforts: ["low", "high"], speeds: [{ id: "fast", label: "Fast" }] },
        { id: "m2", title: "Model Two", efforts: ["low", "high"], speeds: [{ id: "fast", label: "Fast" }] },
      ],
      start(_options, sink) {
        return {
          send(message) {
            received.push({ text: message.text, plan: message.plan, model: message.model, effort: message.effort, speed: message.speed });
            if (message.plan) sink.plan?.(`p-${received.length}`, `Plan for ${message.text}`);
            else sink.text(`t-${received.length}`, `Done ${message.text}`);
            sink.ended({});
          },
          stop() {},
          async close() {},
        };
      },
    };
    engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), chatModule({ drivers: { planner: driver }, idleMs: 60_000 })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const first = (await client.run("chat_send", { text: "first", model: "m1" })).data as Turn;
    const firstUser = first.items.find((item) => item.kind === "user")!;

    // Edit normal message with explicit plan: true + model/effort/speed overrides.
    const toPlan = (await client.run("chat_edit", {
      chat: first.chat.id,
      item: firstUser.id,
      text: "first planned",
      plan: true,
      model: "m2",
      effort: "high",
      speed: "fast",
    })).data as Turn;
    expect(received.at(-1)).toEqual({ text: "first planned", plan: true, model: "m2", effort: "high", speed: "fast" });
    expect(toPlan.chat).toMatchObject({ model: "m2", effort: "high", speed: "fast" });
    const planUser = toPlan.items.find((item) => item.kind === "user")!;
    expect(planUser.kind === "user" && planUser.plan).toBe(true);

    // Edit without `plan` keeps the edited message's original plan mode (true).
    const keepPlan = (await client.run("chat_edit", { chat: first.chat.id, item: planUser.id, text: "still planned" })).data as Turn;
    expect(received.at(-1)?.plan).toBe(true);
    const secondPlanUser = keepPlan.items.find((item) => item.kind === "user")!;

    // Edit a plan message with explicit plan: false switches it back to normal execution mode.
    const toNormal = (await client.run("chat_edit", { chat: first.chat.id, item: secondPlanUser.id, text: "now build", plan: false })).data as Turn;
    expect(received.at(-1)?.plan).toBeUndefined();
    const normalUser = toNormal.items.find((item) => item.kind === "user")!;
    expect(normalUser.kind === "user" && normalUser.plan).toBeUndefined();
  });

  test("chat_send sniffs image magic bytes so misnamed pictures save with their real format and bogus ones are rejected", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const misnamedFile = path.join(temp, "screenshot.png");
    writeFileSync(misnamedFile, jpeg);
    const bogusFile = path.join(temp, "fake.png");
    writeFileSync(bogusFile, "not actually an image");

    // Both a misnamed file path and a mislabeled data:image/png URL carrying JPEG bytes save as .jpg.
    const sent = (await client.run("chat_send", {
      text: "check these",
      images: [misnamedFile, `data:image/png;base64,${jpeg.toString("base64")}`],
    })).data as Turn;
    const user = sent.items.find((item) => item.kind === "user");
    expect(user?.kind === "user" && user.images).toEqual([
      expect.stringMatching(/-1\.jpg$/),
      expect.stringMatching(/-2\.jpg$/),
    ]);

    // Non-image bytes disguised with a .png extension or data:image/png URL are rejected for --images,
    // while --files keeps them as ordinary file attachments rather than failing the turn.
    expect(await failure(client.run("chat_send", { text: "bad file", images: [bogusFile] }))).toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("isn't a PNG, JPEG, WebP or GIF picture"),
    });
    expect(await failure(client.run("chat_send", { text: "bad data", images: [`data:image/png;base64,${Buffer.from("hello").toString("base64")}`] }))).toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("PNG, JPEG, WebP or GIF"),
    });
    const asFile = (await client.run("chat_send", { text: "attach bogus", files: [bogusFile] })).data as Turn;
    const asFileUser = asFile.items.find((item) => item.kind === "user");
    expect(asFileUser?.kind === "user" && asFileUser.images).toBeUndefined();
    expect(asFileUser?.kind === "user" && asFileUser.files).toEqual([expect.stringMatching(/\/fake\.png$/)]);
  });

  test("chat_edit can switch agents on rewind, validates the target agent before undoing, and hands off earlier turns", async () => {
    await engine.close();
    const seen: Array<{ agent: string; text: string; model?: string; plan?: boolean }> = [];
    const makeDriver = (id: string, title: string, plans: boolean): AgentDriver => ({
      title,
      plans,
      models: async () => [{ id: `${id}-m1`, title: `${title} M1`, default: true }],
      start(_options, sink) {
        return {
          send(message) {
            seen.push({ agent: id, text: message.text, model: message.model, plan: message.plan });
            if (message.text.startsWith("write note")) writeFileSync(path.join(project, "note.txt"), `${id}\n`);
            sink.text(`${id}-${seen.length}`, `${title} replied`);
            sink.ended({});
          },
          stop() {},
          async close() {},
        };
      },
    });
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), chatModule({ drivers: { alpha: makeDriver("alpha", "Alpha", true), beta: makeDriver("beta", "Beta", false) }, idleMs: 60_000 })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const first = (await client.run("chat_send", { agent: "alpha", text: "first turn", model: "alpha-m1" })).data as Turn;
    const second = (await client.run("chat_send", { chat: first.chat.id, text: "write note", plan: true })).data as Turn;
    const secondUser = second.items.find((item) => item.kind === "user")!;
    expect(existsSync(path.join(project, "note.txt"))).toBe(true);

    // Unknown target agent fails BEFORE rolling back files or writing a rewound item.
    expect(await failure(client.run("chat_edit", { chat: first.chat.id, item: secondUser.id, text: "nope", agent: "ghost" }))).toMatchObject({
      code: "invalid_input",
    });
    expect(existsSync(path.join(project, "note.txt"))).toBe(true);

    // Switching to beta (which lacks plan mode) on edit rolls back note.txt, drops inherited plan, emits switched, and hands off turn 1.
    const edited = (await client.run("chat_edit", {
      chat: first.chat.id,
      item: secondUser.id,
      text: "try beta",
      agent: "beta",
      model: "beta-m1",
    })).data as Turn;
    expect(existsSync(path.join(project, "note.txt"))).toBe(false);
    expect(edited.chat).toMatchObject({ agent: "beta", model: "beta-m1" });
    expect(edited.items[0]).toMatchObject({ kind: "rewound", from: secondUser.id, edited: true });
    expect(edited.items[1]).toMatchObject({ kind: "switched", agent: "beta", from: "alpha" });
    expect(seen.at(-1)).toMatchObject({ agent: "beta", model: "beta-m1", plan: undefined });
    expect(seen.at(-1)?.text).toContain("try beta");
    expect(seen.at(-1)?.text).toContain("Person: first turn\n\nAlpha: Alpha replied");
  });

  test("handoffOf drops oldest whole messages without mid-message slicing and preserves structured context", () => {
    const at = "2026-12-18T00:00:00.000Z";
    const items: ChatItem[] = [
      { id: "1", at, kind: "user", text: `Oldest message ${"A".repeat(400)}` },
      { id: "2", at, kind: "agent", text: `Oldest reply ${"B".repeat(400)}` },
      { id: "3", at, kind: "plan", text: "# Old Plan\n1. Deprecated" },
      { id: "4", at, kind: "plan", text: "# Current Plan\n1. Add boss arena" },
      {
        id: "5",
        at,
        kind: "questions",
        questions: [{ id: "style", question: "Which art style?", options: [{ label: "Pixel art" }], other: false }],
        answers: { style: ["Pixel art"] },
      },
      { id: "6", at, kind: "tool", title: "Ran npm test", status: "failed", detail: "first failure", step: { action: "command", target: "npm test" } },
      { id: "7", at, kind: "tool", title: "Ran npm test", status: "done", detail: "passed", step: { action: "command", target: "npm test" } },
      { id: "8", at, kind: "tool", title: "Ran npm run build", status: "failed", detail: "TS2322 type mismatch", step: { action: "command", target: "npm run build" } },
      { id: "9", at, kind: "changes", checkpoint: "cp1", count: 2, files: [{ path: "src/boss.ts", change: "added" }, { path: "src/arena.ts", change: "modified" }] },
      { id: "10", at, kind: "changes", checkpoint: "cp2", count: 1, files: [{ path: "src/undone.ts", change: "added" }], undone: true },
      { id: "11", at, kind: "user", text: "Latest user ask" },
      { id: "12", at, kind: "agent", text: "Latest reply" },
      { id: "13", at, kind: "note", text: "Stopped.", about: "stopped" },
    ];

    const summary = handoffOf(items, "Another agent joined", "The project's files are as that conversation left them.", () => "Claude Code", undefined, 800);
    // Drops oldest whole messages cleanly without slicing inside "AAAA..." or "BBBB...".
    expect(summary).toContain("[2 earlier messages omitted]");
    expect(summary).not.toContain("AAAA");
    expect(summary).not.toContain("BBBB");
    expect(summary).toContain("Person: Latest user ask\n\nClaude Code: Latest reply");
    // Structured key context preserves latest plan, Q&A, unresolved failures (excluding resolved ones), stop reason, and non-undone modified files.
    expect(summary).toContain("Latest proposed plan:\n  # Current Plan\n  1. Add boss arena");
    expect(summary).not.toContain("Old Plan");
    expect(summary).toContain("Which art style?: Pixel art");
    expect(summary).toContain("Ran npm run build: TS2322 type mismatch");
    expect(summary).not.toContain("first failure");
    expect(summary).toContain("Last turn ended early (stopped by user)");
    expect(summary).toContain("Modified files: src/boss.ts, src/arena.ts");
    expect(summary).not.toContain("src/undone.ts");
  });

  test("structured error diagnostics propagate through failed turns and redact secrets and proxy credentials", async () => {
    await engine.close();
    const prevProxy = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://alice:p4ssw0rdSecret@proxy.internal.test:8080/ignored?token=abc";
    try {
      // Unit checks on redaction, host-only proxy sanitization, and text extraction.
      expect(sanitizeProxyHost("http://alice:p4ssw0rdSecret@proxy.internal.test:8080/path?x=1")).toBe("http://proxy.internal.test:8080");
      expect(redactDiagnosticText("Authorization: Bearer super_secret_token_12345 sk-proj-abcdefghijklmno")).toBe("Authorization: Bearer [redacted] [redacted]");
      const jsonError = '{"api_key":"raw_secret","password":"pw","status":429,"request_id":"req_abc"}';
      expect(redactDiagnosticText(jsonError)).toBe('{"api_key":"[redacted]","password":"[redacted]","status":429,"request_id":"req_abc"}');
      expect(extractDiagnosticsFromText(jsonError)).toEqual({ status: 429, requestId: "req_abc" });
      expect(
        extractDiagnosticsFromText(
          '422: {"message":"请求未能完成，请稍后重试。","type":"gateway_error","param":"","code":"gateway_model_group_unavailable"}',
        ),
      ).toEqual({
        status: 422,
        code: "gateway_model_group_unavailable",
      });
      expect(extractDiagnosticsFromText("HTTP 502 Bad Gateway (request_id: req_98765432, ECONNRESET)")).toEqual({
        status: 502,
        requestId: "req_98765432",
        code: "ECONNRESET",
      });
      expect(
        sanitizeDiagnostics(
          {
            status: 502,
            provider: "openai",
            model: "openai/gpt-5",
            requestId: "req_xyz123",
            proxy: "http://user:pw@proxy.internal.test:8080/foo",
            retries: 2,
            code: "upstream_error",
            detail: "failed with Bearer my_secret_token and http://bob:pw@proxy.internal.test:8080",
          },
          ["pw"],
        ),
      ).toEqual({
        status: 502,
        provider: "openai",
        model: "openai/gpt-5",
        requestId: "req_xyz123",
        proxy: "http://proxy.internal.test:8080",
        retries: 2,
        code: "upstream_error",
        detail: "failed with Bearer [redacted] and http://bob:[redacted]@proxy.internal.test:8080",
      });

      const failingDriver: AgentDriver = {
        title: "Failing",
        models: async () => [{ id: "openai/gpt-5", title: "GPT-5", default: true }],
        start(_options, sink) {
          return {
            send() {
              sink.retrying?.("r1", "Retrying 1/2");
              sink.retrying?.("r1", "Retrying 2/2");
              sink.ended({
                error: "HTTP 503 failed with sk-ant-secretkey1234567890",
                diagnostics: {
                  status: 503,
                  provider: "openai",
                  model: "openai/gpt-5",
                  requestId: "req_fail_42",
                  code: "overloaded_error",
                  detail: "Upstream rejected Bearer secret_header_token via p4ssw0rdSecret",
                },
              });
            },
            stop() {},
            async close() {},
          };
        },
      };
      engine = await startEngine({
        home: path.join(temp, "home"),
        modules: [projectModule(), chatModule({ drivers: { failing: failingDriver } })],
      });
      client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

      const started = (await client.run("chat_start", { agent: "failing" })).data as ChatSummary;
      await expect(send("boom", { chat: started.id })).rejects.toThrow("HTTP 503 failed with [redacted]");
      const shown = (await client.run("chat_show", { chat: started.id })).data as Turn;
      const errNote = shown.items.find((item) => item.kind === "note" && item.about === "error");
      expect(errNote).toMatchObject({
        kind: "note",
        about: "error",
        text: "HTTP 503 failed with [redacted]",
        diagnostics: {
          status: 503,
          provider: "openai",
          model: "openai/gpt-5",
          requestId: "req_fail_42",
          proxy: "http://proxy.internal.test:8080",
          retries: 2,
          code: "overloaded_error",
          detail: "Upstream rejected Bearer [redacted] via [redacted]",
        },
      });
      const rawJsonl = readFileSync(path.join(project, ".ohmygame/chats", `${started.id}.jsonl`), "utf8");
      expect(rawJsonl).not.toContain("secret_header_token");
      expect(rawJsonl).not.toContain("p4ssw0rdSecret");
      expect(rawJsonl).not.toContain("sk-ant-secretkey1234567890");
    } finally {
      if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevProxy;
    }
  });

  test("stopping a turn delivers INTERRUPTED_NOTICE once to the next user turn without polluting visible text or /compact", async () => {
    await engine.close();
    const received: string[] = [];
    const driver: AgentDriver = {
      title: "Recorder",
      models: async () => [],
      start(_options, sink) {
        let timer: NodeJS.Timeout | undefined;
        return {
          send(message) {
            received.push(message.text);
            if (message.text.includes("wait forever")) {
              timer = setTimeout(() => {
                sink.text("t", "finished");
                sink.ended({});
              }, 10_000);
              return;
            }
            sink.text(`r-${received.length}`, `ok:${received.length}`);
            sink.ended({});
          },
          stop() {
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
              sink.ended({ stopped: true });
            }
          },
          async close() {},
        };
      },
    };
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), chatModule({ drivers: { recorder: driver } })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const chat = (await client.run("chat_start", { agent: "recorder" })).data as ChatSummary;
    const held = await sendLater("wait forever", { chat: chat.id });
    for (let tries = 0; tries < 100 && received.length === 0; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    await client.run("chat_stop", { chat: chat.id });
    await finished(held);

    // Control slash commands stay clean and do not consume the interrupted notice.
    await send("/compact", { chat: chat.id });
    expect(received.at(-1)).toBe("/compact");

    // Next normal user message carries INTERRUPTED_NOTICE to the agent while keeping visible user text clean.
    const next = await send("keep going", { chat: chat.id });
    expect(received.at(-1)).toBe(`keep going\n\n${INTERRUPTED_NOTICE}`);
    const nextUser = next.items.find((item) => item.kind === "user");
    expect(nextUser?.kind === "user" && nextUser.text).toBe("keep going");

    // Delivered once only: subsequent turn receives plain text.
    await send("afterward", { chat: chat.id });
    expect(received.at(-1)).toBe("afterward");

    // After another stop, a slash skill keeps `/name` at the start so drivers still parse it.
    const held2 = await sendLater("wait forever 2", { chat: chat.id });
    for (let tries = 0; tries < 100 && received.length < 5; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    await client.run("chat_stop", { chat: chat.id });
    await finished(held2);
    await send("/my-skill extra", { chat: chat.id });
    expect(received.at(-1)).toBe(`/my-skill extra\n\n${INTERRUPTED_NOTICE}`);
  });

  test("readImageFiles surfaces read project images (including SVG) while ignoring source files and deduplicating generated media", async () => {
    const put = (rel: string, content = "img") => {
      const full = path.join(project, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
      return full;
    };
    put("assets/existing.png", "png-bytes");
    put("assets/icon.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>");
    put("assets/empty.png", "");
    put("src/game.ts", "const hero = 'assets/existing.png';");
    put(".tmp/scratch.png", "tmp");
    put(".ohmygame/chats/c1/a.png", "chat");
    const outside = path.join(temp, "outside.png");
    writeFileSync(outside, "outside");

    expect(readImageFiles(project, { action: "read", target: "assets/existing.png" })).toEqual(["assets/existing.png"]);
    expect(readImageFiles(project, { action: "read", target: "assets/icon.svg" })).toEqual(["assets/icon.svg"]);
    expect(readImageFiles(project, { action: "read", target: "assets/empty.png" })).toEqual([]);
    expect(readImageFiles(project, { action: "read", target: "assets/invalid\0name.png" })).toEqual([]);
    expect(readImageFiles(project, { action: "read", target: "assets/existing.png/child.png" })).toEqual([]);
    expect(readImageFiles(project, { action: "read", target: "assets/bad:name?.png" })).toEqual([]);
    if (process.platform !== "win32") {
      symlinkSync("loop.png", path.join(project, "assets/loop.png"));
      expect(readImageFiles(project, { action: "read", target: "assets/loop.png" })).toEqual([]);
    }
    expect(readImageFiles(project, { action: "read", target: "src/game.ts" })).toEqual([]);
    expect(readImageFiles(project, { action: "read", target: ".tmp/scratch.png" })).toEqual([]);
    expect(readImageFiles(project, { action: "read", target: ".ohmygame/chats/c1/a.png" })).toEqual([]);
    expect(readImageFiles(project, { action: "read", target: outside })).toEqual([]);
    expect(readImageFiles(project, { action: "edit", target: "assets/existing.png" })).toEqual([]);

    // End-to-end: reading images attaches thumbnails, reading code does not, and reading a just-generated image does not duplicate it.
    await engine.close();
    const readerDriver: AgentDriver = {
      title: "Reader",
      models: async () => [],
      start(_options, sink) {
        return {
          send() {
            const fresh = put("assets/generated.png", "fresh-gen-bytes");
            sink.tool("t1", "Generated sprite", "done", fresh, { action: "command", target: "omg gen image sprite" });
            sink.tool("t2", "Read assets/generated.png", "done", "image bytes", { action: "read", target: "assets/generated.png" });
            sink.tool("t3", "Read assets/existing.png", "done", "image bytes", { action: "read", target: "assets/existing.png" });
            sink.tool("t4", "Read assets/icon.svg", "done", "<svg/>", { action: "read", target: "assets/icon.svg" });
            sink.tool("t5", "Read src/game.ts", "done", "assets/existing.png", { action: "read", target: "src/game.ts" });
            sink.text("a1", "Looked at the sprites.");
            sink.ended({});
          },
          stop() {},
          async close() {},
        };
      },
    };
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), chatModule({ drivers: { reader: readerDriver } })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const turn = await send("inspect sprites");
    const tools = turn.items.filter((item): item is Extract<ChatItem, { kind: "tool" }> => item.kind === "tool");
    expect(tools.find((t) => t.title === "Generated sprite")?.files).toEqual(["assets/generated.png"]);
    // Duplicate read of the same generated image in the same turn is reconciled away.
    expect(tools.find((t) => t.title === "Read assets/generated.png")?.files).toBeUndefined();
    // Existing pre-turn images read explicitly surface cleanly.
    expect(tools.find((t) => t.title === "Read assets/existing.png")?.files).toEqual(["assets/existing.png"]);
    expect(tools.find((t) => t.title === "Read assets/icon.svg")?.files).toEqual(["assets/icon.svg"]);
    // Reading source code that mentions an image path never attaches thumbnails.
    expect(tools.find((t) => t.title === "Read src/game.ts")?.files).toBeUndefined();
  });

  test("discoverAgentCommands finds project .claude/commands, .codex/skills, and .opencode/skills cleanly", async () => {
    const put = (rel: string, content: string) => {
      const full = path.join(project, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    put(".claude/commands/balance.md", "---\ndescription: >\n  Tune weapon\n  balance\nargument-hint: <weapon>\n---\nBalance values.");
    put(".claude/commands/game/tune.md", "# Tune physics\nAdjust gravity and jump arcs.");
    put(".claude/commands/hidden.md", "---\nuser-invocable: false\ndescription: Internal\n---\nHidden.");
    put(".codex/skills/pixel-polish/SKILL.md", "---\nname: pixel-polish\ndescription: Polish pixel art edges\n---\nInstructions.");
    put(".opencode/skills/shader-pass/SKILL.md", "---\nname: shader-pass\ndescription: Build post-processing shaders\n---\nInstructions.");
    put(".opencode/skills/quick-tip.md", "---\ndescription: Quick OpenCode tip\n---\nTip.");
    put(".opencode/skills/node_modules/ignored/SKILL.md", "---\nname: ignored\ndescription: Must be skipped\n---\nNo.");

    expect(await discoverAgentCommands("claude", project)).toEqual([
      { name: "balance", description: "Tune weapon balance", argument: "<weapon>" },
      { name: "game:tune", description: "Tune physics" },
    ]);
    expect(await discoverAgentCommands("codex", project)).toEqual([
      { name: "pixel-polish", description: "Polish pixel art edges" },
    ]);
    expect(await discoverAgentCommands("opencode", project)).toEqual([
      { name: "quick-tip", description: "Quick OpenCode tip" },
      { name: "shader-pass", description: "Build post-processing shaders" },
    ]);
  });

  test("chat_send and chat_edit check effort and speed from cached models without spawning driver.models()", async () => {
    let modelsCalls = 0;
    let releaseRefresh: (() => void) | undefined;
    const sent: { effort?: string; speed?: string }[] = [];
    const driver: AgentDriver = {
      title: "CachedModelsAgent",
      async models() {
        modelsCalls++;
        if (modelsCalls === 2) await new Promise<void>((resolve) => { releaseRefresh = resolve; });
        return [
          {
            id: "fast-1",
            title: "Fast 1",
            default: true,
            efforts: ["low", "high"],
            speeds: [{ id: "priority", label: "Fast" }],
          },
        ];
      },
      start(_options, sink) {
        return {
          send(message) {
            sent.push({ effort: message.effort, speed: message.speed });
            sink.text("reply", "ok");
            sink.ended({});
          },
          stop() {},
          async close() {},
        };
      },
    };

    await engine.close();
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), chatModule({ drivers: { cached: driver }, idleMs: 60_000 })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    // Cold cache: chat_send with effort/speed never blocks on driver.models().
    const first = (await client.run("chat_send", { agent: "cached", text: "hi", effort: "high", speed: "priority" })).data as Turn;
    expect(modelsCalls).toBe(0);
    expect(sent).toEqual([{ effort: "high", speed: "priority" }]);

    // Warm cache: chat_models populates the cache; invalid effort/speed is refused on both chat_send and chat_edit without re-listing.
    await client.run("chat_models", { agent: "cached" });
    expect(modelsCalls).toBe(1);
    await expect(client.run("chat_send", { chat: first.chat.id, text: "bad effort", effort: "turbo" })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("not turbo") },
    });
    await expect(client.run("chat_send", { chat: first.chat.id, text: "bad speed", speed: "warp" })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("not warp") },
    });
    await expect(client.run("chat_edit", { chat: first.chat.id, item: first.items[0]!.id, text: "edited", effort: "turbo" })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("not turbo") },
    });
    expect(modelsCalls).toBe(1);

    // Refresh in-flight preserves previous resolved models for concurrent chat_send validation.
    const refreshing = client.run("chat_models", { agent: "cached", refresh: true });
    while (!releaseRefresh) await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(client.run("chat_send", { chat: first.chat.id, text: "mid refresh", effort: "turbo" })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("not turbo") },
    });
    releaseRefresh();
    await refreshing;
    expect(modelsCalls).toBe(2);

    // Stale cache (>10 min TTL): chat_send still validates against stale cached models without spawning driver.models().
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    try {
      await client.run("chat_send", { chat: first.chat.id, text: "still fast", effort: "low", speed: "priority" });
      await expect(client.run("chat_send", { chat: first.chat.id, text: "still checked", effort: "turbo" })).rejects.toMatchObject({
        body: { code: "invalid_input", message: expect.stringContaining("not turbo") },
      });
      expect(modelsCalls).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }

    // Empty model lists are never negative-cached for 10 min, and auth sign-in transitions invalidate cached models.
    let emptyCalls = 0;
    let signedIn = false;
    const recoveringDriver: AgentDriver = {
      title: "RecoveringAgent",
      auth: async () => ({ signedIn }),
      async models() {
        emptyCalls++;
        if (emptyCalls === 1) return [];
        return [{ id: signedIn ? "signed-in-model" : "anon-model", title: "Model", default: true }];
      },
      start: () => ({ send() {}, stop() {}, async close() {} }),
    };
    await engine.close();
    engine = await startEngine({
      home: path.join(temp, "home-recover"),
      modules: [projectModule(), chatModule({ drivers: { rec: recoveringDriver }, idleMs: 60_000 })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
    expect(((await client.run("chat_models", { agent: "rec" })).data as { models: unknown[] }).models).toEqual([]);
    expect(((await client.run("chat_models", { agent: "rec" })).data as { models: { id: string }[] }).models.map((m) => m.id)).toEqual(["anon-model"]);
    expect(emptyCalls).toBe(2);

    // Sign-in transition invalidates the warm cache without requiring `refresh: true`.
    signedIn = true;
    const authJump = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
    try {
      await client.run("chats");
      expect(((await client.run("chat_models", { agent: "rec" })).data as { models: { id: string }[] }).models.map((m) => m.id)).toEqual(["signed-in-model"]);
      expect(emptyCalls).toBe(3);
    } finally {
      authJump.mockRestore();
    }

    // mediaFileStat returns undefined on unreadable paths (EACCES) instead of crashing the stream handler.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const lockedDir = path.join(project, "locked-media");
      mkdirSync(lockedDir);
      writeFileSync(path.join(lockedDir, "secret.png"), "png");
      chmodSync(lockedDir, 0o000);
      try {
        expect(mediaFileStat(path.join(lockedDir, "secret.png"))).toBeUndefined();
      } finally {
        chmodSync(lockedDir, 0o755);
      }
    }
  });

  test("in-chat preview intent stays read-only across all permission modes, unchanged previews never run, and plan turns block mode-switch auto-approval", async () => {
    const runs = { public: 0, install: 0, noop: 0 };
    const probeModule = () => ({ catalog }: { catalog: { register: (...entries: ReturnType<typeof defineEntry>[]) => void } }) => {
      catalog.register(
        defineEntry({
          name: "probe_public",
          command: ["probe", "public"],
          summary: "Publish a probe",
          risk: "public",
          scope: "project",
          input: Type.Object({ title: Type.String() }),
          preview: async (input) => ({ text: `Would publish "${input.title}".`, data: { title: input.title, files: ["index.html"] } }),
          run: async (input) => {
            runs.public++;
            return { text: `Published "${input.title}".` };
          },
        }),
        defineEntry({
          name: "probe_install",
          command: ["probe", "install"],
          summary: "Install a probe",
          risk: "write",
          scope: "project",
          input: Type.Object({ name: Type.String() }),
          preview: async (input) => ({ text: `Would install ${input.name}.`, data: { name: input.name } }),
          run: async (input) => {
            runs.install++;
            return { text: `Installed ${input.name}.` };
          },
        }),
        defineEntry({
          name: "probe_noop",
          command: ["probe", "noop"],
          summary: "Check for updates with nothing to change",
          risk: "write",
          scope: "project",
          input: Type.Object({}),
          preview: async () => ({ unchanged: { text: "Already up to date.", data: { updated: [] } } }),
          run: async () => {
            runs.noop++;
            return { text: "Unexpected run" };
          },
        }),
      );
      return { async stop() {} };
    };

    let finishTurn: (() => void) | undefined;
    const holdDriver: AgentDriver = {
      title: "Hold",
      plans: true,
      models: async () => [],
      start(_options, sink) {
        return {
          send() {
            finishTurn = () => sink.ended({});
          },
          stop() {
            sink.ended({ stopped: true });
          },
          async close() {},
        };
      },
    };

    await engine.close();
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), probeModule(), chatModule({ drivers: { hold: holdDriver }, idleMs: 60_000 })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const callEntry = (name: string, body: unknown, opts: { chat?: string; yes?: boolean } = {}) =>
      fetch(`${engine.url}/v1/call/${name}${opts.yes ? "?yes=1" : ""}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${engine.token}`,
          "content-type": "application/json",
          [CWD_HEADER]: encodeURIComponent(project),
          ...(opts.chat ? { [CHAT_HEADER]: opts.chat } : {}),
        },
        body: JSON.stringify(body),
      });

    // Unchanged preview outside a chat returns 200 directly without calling run().
    const outsideNoop = await callEntry("probe_noop", {});
    expect(outsideNoop.status).toBe(200);
    expect(await outsideNoop.json()).toMatchObject({ ok: true, result: { text: "Already up to date.", data: { updated: [] } } });
    expect(runs.noop).toBe(0);

    const chat = ((await client.run("chat_start", { agent: "hold", mode: "ask" })).data as ChatSummary).id;
    const turn = client.run("chat_send", { chat, text: "check" });
    await vi.waitFor(() => expect(finishTurn).toBeDefined());

    const openConfirms = async () =>
      ((await client.run("chat_show", { chat })).data as Turn).items.filter((item) => item.kind === "confirm" && !item.answer);

    // Preview intent (without ?yes=1) NEVER runs and NEVER opens a confirm card in any permission mode.
    for (const mode of ["ask", "accept-edits", "auto", "bypass"] as const) {
      await client.run("chat_mode", { chat, mode });
      const pubPreview = await callEntry("probe_public", { title: mode }, { chat });
      expect(pubPreview.status).toBe(428);
      expect(await pubPreview.json()).toMatchObject({ ok: false, confirm: { text: `Would publish "${mode}".`, data: { title: mode, files: ["index.html"] } } });

      const writePreview = await callEntry("probe_install", { name: mode }, { chat });
      expect(writePreview.status).toBe(428);
      expect(await writePreview.json()).toMatchObject({ ok: false, confirm: { text: `Would install ${mode}.`, data: { name: mode } } });

      const noopPreview = await callEntry("probe_noop", {}, { chat });
      expect(noopPreview.status).toBe(200);
      expect(await noopPreview.json()).toMatchObject({ ok: true, result: { text: "Already up to date." } });

      expect(await openConfirms()).toEqual([]);
      expect(runs).toEqual({ public: 0, install: 0, noop: 0 });
    }

    // With ?yes=1, write+preview executes in auto, while public+preview still prompts in auto and executes in bypass; noop never calls run().
    await client.run("chat_mode", { chat, mode: "auto" });
    expect(await (await callEntry("probe_install", { name: "auto-ok" }, { chat, yes: true })).json()).toMatchObject({ ok: true, result: { text: "Installed auto-ok." } });
    expect(runs.install).toBe(1);
    expect(await (await callEntry("probe_noop", {}, { chat, yes: true })).json()).toMatchObject({ ok: true, result: { text: "Already up to date." } });
    expect(runs.noop).toBe(0);

    const autoPub = callEntry("probe_public", { title: "AutoGate" }, { chat, yes: true }).then((r) => r.json());
    await vi.waitFor(async () => expect(await openConfirms()).toHaveLength(1));
    await client.run("chat_answer", { chat, question: (await openConfirms())[0]!.id, answer: "no" });
    expect(await autoPub).toMatchObject({ ok: false });
    expect(runs.public).toBe(0);

    await client.run("chat_mode", { chat, mode: "accept-edits" });
    const acceptWrite = callEntry("probe_install", { name: "gated" }, { chat, yes: true }).then((r) => r.json());
    await vi.waitFor(async () => expect(await openConfirms()).toHaveLength(1));
    await client.run("chat_answer", { chat, question: (await openConfirms())[0]!.id, answer: "no" });
    expect(await acceptWrite).toMatchObject({ ok: false });
    expect(runs.install).toBe(1);

    await client.run("chat_mode", { chat, mode: "bypass" });
    expect(await (await callEntry("probe_public", { title: "BypassOk" }, { chat, yes: true })).json()).toMatchObject({ ok: true, result: { text: 'Published "BypassOk".' } });
    expect(runs.public).toBe(1);

    finishTurn!();
    await turn;

    // Plan turns stay read-only even if the user switches mode to auto or bypass while a confirm card is open.
    finishTurn = undefined;
    await client.run("chat_mode", { chat, mode: "ask" });
    const planTurn = client.run("chat_send", { chat, text: "plan only", plan: true });
    await vi.waitFor(() => expect(finishTurn).toBeDefined());

    const planInstall = callEntry("probe_install", { name: "during-plan" }, { chat, yes: true }).then((r) => r.json());
    await vi.waitFor(async () => expect(await openConfirms()).toHaveLength(1));
    const planConfirmId = (await openConfirms())[0]!.id;
    await client.run("chat_mode", { chat, mode: "auto" });
    await client.run("chat_mode", { chat, mode: "bypass" });
    expect((await openConfirms()).map((item) => item.id)).toEqual([planConfirmId]);
    expect(runs.install).toBe(1);

    await client.run("chat_answer", { chat, question: planConfirmId, answer: "no" });
    expect(await planInstall).toMatchObject({ ok: false });
    expect(runs.install).toBe(1);

    finishTurn!();
    await planTurn;
  });

  test("listChatSummaries omits items, usageRows preserves turn duration across steered messages, and checkpointDiff skips reading >1 MB files", async () => {
    const id = "fastsum1";
    createChat(project, { id, agent: "fake", title: "Fast summary", createdAt: "2026-12-20T10:00:00.000Z" });
    appendItem(project, id, { id: "u1", at: "2026-12-20T10:00:00.000Z", kind: "user", text: "build" });
    appendItem(project, id, { id: "u2", at: "2026-12-20T10:00:10.000Z", kind: "user", text: "also polish", steered: true });
    appendItem(project, id, { id: "a1", at: "2026-12-20T10:00:30.000Z", kind: "agent", text: "done" });
    appendItem(project, id, {
      id: "usage1",
      at: "2026-12-20T10:00:30.000Z",
      kind: "usage",
      agent: "fake",
      model: "fake-1",
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
    });

    const summaries = listChatSummaries(project);
    expect(summaries.find((entry) => entry.meta.id === id)?.meta).toMatchObject({ id, title: "Fast summary", agent: "fake" });
    expect("items" in summaries[0]!).toBe(false);

    // Turn duration measures from initial user prompt (10:00:00) to turn end (10:00:30) = 30s, not reset by steered u2 (10:00:10).
    const rows = usageRows([project]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.durationMs).toBe(30_000);

    // checkpointDiff guards >1 MB files with lstat() before reading contents.
    const bigFile = path.join(project, "big.txt");
    writeFileSync(bigFile, "a".repeat(1_100_000));
    const before = await snapshot(project);
    writeFileSync(bigFile, "b".repeat(1_200_000));
    const after = await snapshot(project);
    const cpId = await saveCheckpoint(project, before.files, after.files);
    const diffs = await checkpointDiff(project, cpId, { path: "big.txt" });
    expect(diffs).toEqual([
      { path: "big.txt", change: "modified", added: 0, removed: 0, large: true, bytes: { before: 1_100_000, after: 1_200_000 } },
    ]);

    // countTextLines matches splitLines().length (including UTF-8 BOM-only) and countsOnly checkpointDiff matches full counts without hunks.
    expect(countTextLines(Buffer.from(""))).toBe(0);
    expect(countTextLines(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(0);
    expect(countTextLines(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]))).toBe(1);
    expect(countTextLines(Buffer.from("one"))).toBe(1);
    expect(countTextLines(Buffer.from("one\n"))).toBe(1);
    expect(countTextLines(Buffer.from("one\r\ntwo\r\n"))).toBe(2);
    expect(countTextLines(Buffer.from("\n"))).toBe(1);
    expect(countTextLines(Buffer.from([0x61, 0x00, 0x62]))).toBeUndefined();
    expect(countTextLines(Buffer.from([0xff, 0xfe]))).toBeUndefined();
    writeFileSync(path.join(project, "mod.txt"), "alpha\nbeta\ngamma\n");
    writeFileSync(path.join(project, "del.txt"), "gone1\ngone2\n");
    const cBefore = await snapshot(project);
    writeFileSync(path.join(project, "mod.txt"), "alpha\nBETA\ngamma\ndelta\n");
    writeFileSync(path.join(project, "add.txt"), "new1\r\nnew2\r\nnew3");
    rmSync(path.join(project, "del.txt"));
    const cAfter = await snapshot(project);
    const cId = await saveCheckpoint(project, cBefore.files, cAfter.files);
    const fullDiffs = await checkpointDiff(project, cId);
    const countsDiffs = await checkpointDiff(project, cId, undefined, { countsOnly: true });
    expect(countsDiffs.map(({ path: p, change, added, removed }) => ({ path: p, change, added, removed }))).toEqual(
      fullDiffs.map(({ path: p, change, added, removed }) => ({ path: p, change, added, removed })),
    );
    expect(countsDiffs.every((entry) => entry.hunks === undefined)).toBe(true);

    // Scanning >40 chats via listChatSummaries stays accurate across updates without thrashing full transcript reads.
    for (let i = 0; i < 45; i++) {
      const chatId = `bulk${String(i).padStart(2, "0")}`;
      createChat(project, { id: chatId, agent: "fake", title: `Bulk ${i}`, createdAt: `2026-12-20T10:01:${String(i).padStart(2, "0")}.000Z` });
      appendItem(project, chatId, { id: `m${i}`, at: `2026-12-20T10:02:${String(i).padStart(2, "0")}.000Z`, kind: "user", text: `hi ${i}` });
    }
    const bulkFirst = listChatSummaries(project);
    expect(bulkFirst.length).toBeGreaterThanOrEqual(46);
    expect(bulkFirst[0]!.meta.id).toBe("bulk44");
    appendMeta(project, "bulk00", { title: "Renamed bulk 0" });
    appendItem(project, "bulk00", { id: "m0-new", at: "2026-12-20T11:00:00.000Z", kind: "user", text: "bumped" });
    const bulkSecond = listChatSummaries(project);
    expect(bulkSecond[0]!.meta).toMatchObject({ id: "bulk00", title: "Renamed bulk 0" });
    expect(bulkSecond[0]!.updatedAt).toBe("2026-12-20T11:00:00.000Z");
  });

  test("in-place and late tool updates preserve open streaming text, never resurrect settled tools, and never hijack later turns", async () => {
    await engine.close();
    let emitLateRunning: (() => void) | undefined;
    let emitLateFail: (() => void) | undefined;
    const concurrent: AgentDriver = {
      title: "Concurrent",
      models: async () => [],
      start(_options, sink) {
        let turn = 0;
        return {
          send() {
            turn++;
            if (turn === 1) {
              sink.tool("t1", "Read a.ts", "running", undefined, { action: "read", target: "a.ts" });
              sink.text("m1", "Hello ");
              // Redundant running update + in-place completion while parent text is streaming (and inside an unclosed thinking tag).
              sink.tool("t1", "Read a.ts", "running", undefined, { action: "read", target: "a.ts" });
              sink.text("m1", "<thinking>secret");
              sink.tool("t1", "Read a.ts", "done", "ok", { action: "read", target: "a.ts" });
              // Reordered running tick after settlement must be ignored without wiping detail.
              sink.tool("t1", "Read a.ts", "running", undefined, { action: "read", target: "a.ts" });
              sink.text("m1", " hidden</thinking>world");
              emitLateRunning = () => sink.tool("t1", "Read a.ts", "running", undefined, { action: "read", target: "a.ts" });
              emitLateFail = () => sink.tool("t1", "Read a.ts", "failed", "late error", { action: "read", target: "a.ts" });
              sink.ended({});
              return;
            }
            // Even if a new tool flushes open text on m2, resuming deltas on m2 must append after the flushed prefix instead of resetting to "".
            sink.text("m2", "Second ");
            emitLateRunning?.();
            sink.tool("t2", "Read b.ts", "done", "ok", { action: "read", target: "b.ts" });
            emitLateFail?.();
            sink.text("m2", "turn");
            sink.ended({});
          },
          stop() {},
          close: async () => {},
        };
      },
    };
    engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), chatModule({ drivers: { concurrent }, idleMs: 60_000 })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const first = (await client.run("chat_send", { text: "first" })).data as Turn;
    const chatId = first.chat.id;
    expect(first.items.find((i): i is ChatItem & { kind: "tool" } => i.kind === "tool")).toMatchObject({ status: "done", detail: "ok" });

    await client.run("chat_send", { chat: chatId, text: "second" });
    let idlesAfterAgent = 0;
    let sawAgent = false;
    const events = await eventsUntil((event) => {
      if (itemOf("agent")(event)) sawAgent = true;
      if (sawAgent && status("idle")(event)) {
        sawAgent = false;
        idlesAfterAgent++;
      }
      return idlesAfterAgent === 2;
    });
    const deltas = events
      .filter((event) => event.type === "chat.delta")
      .map((event) => event.data as { item: string; offset: number; text: string });
    expect(deltas.map((d) => [d.offset, d.text])).toEqual([
      [0, "Hello "],
      [6, "world"],
      [0, "Second "],
      [7, "turn"],
    ]);
    expect(deltas.some((d) => d.text.includes("secret"))).toBe(false);

    const chat = readChat(project, chatId)!;
    const agents = chat.items.filter((i): i is ChatItem & { kind: "agent" } => i.kind === "agent");
    expect(agents.map((a) => a.text)).toEqual(["Hello world", "Second turn"]);
    // Late update to t1 updated t1 in place without creating a duplicate item or moving after m2.
    const tools = chat.items.filter((i): i is ChatItem & { kind: "tool" } => i.kind === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ title: "Read a.ts", status: "failed", detail: "late error" });
    expect(chat.items.indexOf(tools[0]!)).toBeLessThan(chat.items.indexOf(agents[1]!));
  });

  test("ephemeral helper progress streams on SSE and chat_show without bloating JSONL, preserves failures, and marks unresolved helpers unknown", async () => {
    await engine.close();
    let releaseTurn!: () => void;
    const hold = new Promise<void>((r) => (releaseTurn = r));
    const helperDriver: AgentDriver = {
      title: "HelperDriver",
      models: async () => [],
      start(_options, sink) {
        return {
          send() {
            sink.tool("h1", "Asked a helper: Audit audio", "running", undefined, { action: "helper", target: "Audit audio", helper: { mode: "tracked", role: "audio" } });
            sink.tool("h2", "Asked a helper: Inspect shaders", "running", undefined, { action: "helper", target: "Inspect shaders", helper: { mode: "tracked" } });
            sink.helperProgress?.("h1", {
              state: "running",
              activity: { action: "read", target: "src/audio.ts" },
              activityTitle: "Read src/audio.ts",
              steps: 2,
              recent: [{ title: "Read src/audio.ts", status: "running", step: { action: "read", target: "src/audio.ts" } }],
              lastActivityAt: "2026-12-22T00:00:01.000Z",
            });
            // Failure on h2 must NOT be downgraded or stripped of detail by a trailing bare `done` update.
            sink.tool("h2", "Asked a helper: Inspect shaders", "failed", "shader compile error", { action: "helper", target: "Inspect shaders", helper: { mode: "tracked", outcome: "failed" } });
            sink.tool("h2", "Asked a helper: Inspect shaders", "done", undefined, { action: "helper", target: "Inspect shaders", helper: { mode: "tracked" } });
            void hold.then(() => {
              // End turn while h1 is STILL running -> engine must mark outcome "unknown", not "completed".
              sink.text("m1", "Parent finished early");
              sink.ended({});
            });
          },
          stop() {
            releaseTurn();
          },
          close: async () => {},
        };
      },
    };
    engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), chatModule({ drivers: { helperDriver }, idleMs: 60_000 })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const runningCall = client.run("chat_send", { text: "go" });
    const helperEvents = await eventsUntil((event) => event.type === "chat.helper" && (event.data as { progress: unknown }).progress !== null);
    const liveEvent = helperEvents.find((event) => event.type === "chat.helper")!.data as { chat: string; item: string; progress: { steps?: number; activityTitle?: string } };
    expect(liveEvent.progress).toMatchObject({ steps: 2, activityTitle: "Read src/audio.ts" });

    // `chat_show` while working overlays live ephemeral `helperProgress` and surfaces it in CLI text.
    const liveShow = await client.run("chat_show", { chat: liveEvent.chat });
    expect(liveShow.text).toContain("running · 2 steps · Read src/audio.ts");
    const liveItems = (liveShow.data as { items: ChatItem[] }).items;
    const liveH1 = liveItems.find((each): each is ChatItem & { kind: "tool" } => each.kind === "tool" && each.title.includes("Audit audio"));
    expect(liveH1?.helperProgress).toMatchObject({ steps: 2, activityTitle: "Read src/audio.ts" });

    // Verify `.jsonl` transcript never persisted ephemeral `helperProgress`.
    const rawLines = readFileSync(path.join(project, ".ohmygame", "chats", `${liveEvent.chat}.jsonl`), "utf8").trim().split("\n");
    expect(rawLines.some((line) => line.includes("helperProgress"))).toBe(false);

    releaseTurn();
    await runningCall;

    const after = readChat(project, liveEvent.chat)!;
    const tools = after.items.filter((i): i is ChatItem & { kind: "tool" } => i.kind === "tool");
    const h1 = tools.find((t) => t.title.includes("Audit audio"));
    const h2 = tools.find((t) => t.title.includes("Inspect shaders"));
    expect(h1?.step?.helper).toMatchObject({ mode: "tracked", role: "audio", outcome: "unknown", steps: 2 });
    expect(h1?.helperProgress).toBeUndefined();
    expect(h2).toMatchObject({ status: "failed", detail: "shader compile error" });
    const finalShow = await client.run("chat_show", { chat: liveEvent.chat });
    expect(finalShow.text).toContain("still running in background");
    // Exported Markdown must never stamp `✓` on unresolved (`unknown`) or launch-only helpers.
    const exported = await client.run("chat_export", { chat: liveEvent.chat, format: "markdown" });
    expect(exported.text).toContain("• **Asked a helper: Audit audio**");
    expect(exported.text).not.toContain("✓ **Asked a helper: Audit audio**");

    // Reopening a chat whose persisted transcript had a running native helper settles it as interrupted after restart.
    await engine.close();
    const crashedId = "crsh0001";
    const t0 = "2026-12-26T00:00:00.000Z";
    mkdirSync(path.join(project, ".ohmygame", "chats"), { recursive: true });
    writeFileSync(
      path.join(project, ".ohmygame", "chats", `${crashedId}.jsonl`),
      [
        JSON.stringify({ meta: { version: 1, id: crashedId, agent: "helperDriver", title: "Crash", createdAt: t0 } }),
        JSON.stringify({ item: { id: "1", at: t0, kind: "user", text: "go" } }),
        JSON.stringify({ item: { id: "2", at: t0, kind: "tool", title: "Asked a helper: Stuck", status: "running", step: { action: "helper", target: "Stuck", helper: { mode: "tracked" } } } }),
      ].join("\n") + "\n",
    );
    engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), chatModule({ drivers: { helperDriver }, idleMs: 60_000 })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
    const recovered = await client.run("chat_show", { chat: crashedId });
    const stuck = (recovered.data as { items: ChatItem[] }).items.find((each): each is ChatItem & { kind: "tool" } => each.kind === "tool" && each.id === "2");
    expect(stuck).toMatchObject({ status: "failed", step: { helper: { mode: "tracked", outcome: "interrupted" } } });
  });

  test("chat_export formats redacted Markdown and structured JSON with failures, folded turns, usage, and local-only file output", async () => {
    const seededId = "exp00001";
    const t0 = "2026-12-23T08:00:00.000Z";
    const t1 = "2026-12-23T08:01:00.000Z";
    const t2 = "2026-12-23T08:02:00.000Z";
    const t3 = "2026-12-23T08:03:00.000Z";
    mkdirSync(path.join(project, ".ohmygame", "chats"), { recursive: true });
    writeFileSync(path.join(project, "ohmygame.json"), `${JSON.stringify({ title: "Star Runner" })}\n`);
    const lines = [
      {
        meta: {
          version: 1,
          id: seededId,
          agent: "fake",
          model: "openrouter/anthropic/claude-3.7-sonnet",
          title: "Fix combat & Bearer sk-secret-token-12345678",
          createdAt: t0,
          session: "secret-native-session-id",
          permission: "auto",
        },
      },
      // Folded earlier attempt.
      { item: { id: "1", at: t0, kind: "user", text: "Old attempt that was rewound" } },
      { item: { id: "2", at: t0, kind: "agent", text: "Old reply" } },
      { item: { id: "3", at: t1, kind: "rewound", from: "1", edited: true } },
      // Active turn with tool success, repeated tool failure, error diagnostics, plan, changes, usage, and secrets.
      { item: { id: "4", at: t1, kind: "user", text: "Run tests with Bearer secret-token-abcdef12", plan: true } },
      {
        item: {
          id: "5",
          at: t1,
          kind: "tool",
          title: "Ran npm test",
          status: "failed",
          detail: "Error with key sk-ant-1234567890abcdef and ```triple``` fence",
          step: { action: "command", target: "npm test" },
        },
      },
      {
        item: {
          id: "6",
          at: t1,
          kind: "tool",
          title: "Ran npm test",
          status: "failed",
          detail: "Second failure",
          step: { action: "command", target: "npm test" },
        },
      },
      {
        item: {
          id: "7",
          at: t2,
          kind: "tool",
          title: "Read <App>.tsx",
          status: "done",
          detail: "export const ok = true;",
          step: { action: "read", target: "src/<App>.tsx" },
        },
      },
      {
        item: {
          id: "8",
          at: t2,
          kind: "note",
          about: "error",
          text: "Request failed for https://user:hunter2@proxy.local:8080",
          diagnostics: { status: 429, provider: "openrouter", model: "openrouter/anthropic/claude-3.7-sonnet", retries: 2, requestId: "req_123" },
        },
      },
      { item: { id: "8b", at: t2, kind: "plan", text: "1. Patch combat loop\n2. Re-run tests" } },
      {
        item: {
          id: "8c",
          at: t2,
          kind: "tool",
          title: "Worker · Worker Proj: Build helper",
          status: "done",
          step: {
            action: "helper",
            target: "Build helper",
            helper: { mode: "tracked", role: "worker", outcome: "completed", delegate: { project: "/Users/secret-local/worker-proj", projectName: "Worker Proj", chat: "child01", agent: "worker" } },
          },
        },
      },
      { item: { id: "9", at: t2, kind: "agent", text: "Fixed the combat loop." } },
      {
        item: {
          id: "10",
          at: t3,
          kind: "usage",
          agent: "fake",
          model: "openrouter/anthropic/claude-3.7-sonnet",
          usage: { input: 1200, cacheRead: 8000, cacheWrite: 500, output: 450, costUsd: 0.03, context: { used: 64000, window: 200000 } },
        },
      },
    ];
    writeFileSync(path.join(project, ".ohmygame", "chats", `${seededId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

    // Default Markdown export omits folded attempts, redacts secrets, escapes HTML in <summary>, and expands failed tools.
    const mdRes = await client.run("chat_export", { chat: seededId });
    const mdData = mdRes.data as { format: string; filename: string; mimeType: string; content: string; summary: { turns: number; foldedTurns: number; toolCalls: number; failedToolCalls: number; failedTools: { name: string; count: number }[]; errors: number } };
    expect(mdData.format).toBe("markdown");
    expect(mdData.mimeType).toBe("text/markdown; charset=utf-8");
    expect(mdData.filename).toMatch(/\.md$/);
    expect(mdRes.text).toBe(mdData.content);
    expect(mdData.content).toContain("**Project**: Star Runner");
    expect(mdData.content).toContain("`openrouter/anthropic/claude-3.7-sonnet` (provider: `openrouter`)");
    expect(mdData.content).toContain("`command: npm test` ×2");
    expect(mdData.content).toContain("Latest context**: 32% (64k / 200k)");
    expect(mdData.content).toContain("Read &lt;App&gt;.tsx");
    expect(mdData.content).toContain("````\nError with key [redacted] and ```triple``` fence\n````");
    expect(mdData.content).not.toContain("Old attempt that was rewound");
    // Secrets and native session ID must never appear in exported text.
    for (const secret of ["sk-secret-token-12345678", "secret-token-abcdef12", "sk-ant-1234567890abcdef", "hunter2", "secret-native-session-id"]) {
      expect(mdData.content).not.toContain(secret);
    }

    // With includeFolded: true, Markdown includes the earlier rewound attempt.
    const withFolded = await client.run("chat_export", { chat: seededId, includeFolded: true });
    expect(withFolded.text).toContain("Earlier attempt #1 (rewound)");
    expect(withFolded.text).toContain("Old attempt that was rewound");

    // JSON export includes version 1, structured summary, folded list, redacted items, and no session ID.
    const jsonRes = await client.run("chat_export", { chat: seededId, format: "json" });
    const parsed = JSON.parse(jsonRes.text);
    expect(parsed.version).toBe(1);
    expect(parsed.project.name).toBe("Star Runner");
    expect(parsed.chat).toMatchObject({ id: seededId, agent: "fake", model: "openrouter/anthropic/claude-3.7-sonnet", provider: "openrouter", permission: "auto" });
    expect(parsed.chat.session).toBeUndefined();
    expect(parsed.folded).toEqual(["1", "2"]);
    expect(parsed.summary).toMatchObject({
      turns: 1,
      foldedTurns: 1,
      toolCalls: 4,
      failedToolCalls: 2,
      failedTools: [{ name: "command: npm test", count: 2 }],
      errors: 1,
      latestContext: { used: 64000, window: 200000 },
    });
    for (const secret of ["sk-secret-token-12345678", "secret-token-abcdef12", "sk-ant-1234567890abcdef", "hunter2", "secret-native-session-id", "/Users/secret-local/worker-proj"]) {
      expect(jsonRes.text).not.toContain(secret);
    }
    expect(jsonRes.text).toContain("Worker Proj");

    // Scoped exports filter to user prompts, agent replies (+ plans), or conversation messages without tool/usage noise.
    const userMd = await client.run("chat_export", { chat: seededId, scope: "user" });
    const userMdData = userMd.data as { scope: string; filename: string; content: string };
    expect(userMdData.scope).toBe("user");
    expect(userMdData.filename).toMatch(/-user-\d{4}-\d{2}-\d{2}\.md$/);
    expect(userMdData.content).toContain("**Scope**: User messages only");
    expect(userMdData.content).toContain("**Messages**: 1");
    expect(userMdData.content).toContain("Run tests with Bearer [redacted]");
    expect(userMdData.content).not.toContain("Fixed the combat loop.");
    expect(userMdData.content).not.toContain("Patch combat loop");
    expect(userMdData.content).not.toContain("Ran npm test");
    expect(userMdData.content).not.toContain("Old attempt that was rewound");

    const userMdFolded = await client.run("chat_export", { chat: seededId, scope: "user", includeFolded: true });
    expect(userMdFolded.text).toContain("**Messages**: 2");
    expect(userMdFolded.text).toContain("Old attempt that was rewound");
    expect(userMdFolded.text).not.toContain("Old reply");

    const userJson = JSON.parse((await client.run("chat_export", { chat: seededId, format: "json", scope: "user" })).text);
    expect(userJson.scope).toBe("user");
    expect(userJson.folded).toEqual(["1"]);
    expect(userJson.items.map((item: { id: string; kind: string }) => [item.id, item.kind])).toEqual([
      ["1", "user"],
      ["4", "user"],
    ]);

    const agentMd = await client.run("chat_export", { chat: seededId, scope: "agent" });
    const agentMdData = agentMd.data as { scope: string; filename: string; content: string };
    expect(agentMdData.scope).toBe("agent");
    expect(agentMdData.filename).toMatch(/-agent-\d{4}-\d{2}-\d{2}\.md$/);
    expect(agentMdData.content).toContain("**Scope**: Agent replies only");
    expect(agentMdData.content).toContain("Proposed plan · Fake agent");
    expect(agentMdData.content).toContain("Patch combat loop");
    expect(agentMdData.content).toContain("Fixed the combat loop.");
    expect(agentMdData.content).not.toContain("Run tests with");
    expect(agentMdData.content).not.toContain("Ran npm test");
    expect(agentMdData.content).not.toContain("Old reply");

    const agentJson = JSON.parse((await client.run("chat_export", { chat: seededId, format: "json", scope: "agent" })).text);
    expect(agentJson.scope).toBe("agent");
    expect(agentJson.folded).toEqual(["2"]);
    expect(agentJson.items.map((item: { id: string; kind: string }) => [item.id, item.kind])).toEqual([
      ["2", "agent"],
      ["8b", "plan"],
      ["9", "agent"],
    ]);

    const messagesMd = await client.run("chat_export", { chat: seededId, scope: "messages" });
    const messagesMdData = messagesMd.data as { scope: string; filename: string; content: string };
    expect(messagesMdData.scope).toBe("messages");
    expect(messagesMdData.filename).toMatch(/-messages-\d{4}-\d{2}-\d{2}\.md$/);
    expect(messagesMdData.content).toContain("**Scope**: Conversation (user & agent)");
    expect(messagesMdData.content).toContain("Run tests with Bearer [redacted]");
    expect(messagesMdData.content).toContain("Patch combat loop");
    expect(messagesMdData.content).toContain("Fixed the combat loop.");
    expect(messagesMdData.content).not.toContain("Ran npm test");
    expect(messagesMdData.content).not.toContain("Read &lt;App&gt;.tsx");
    expect(messagesMdData.content).not.toContain("Request failed");
    expect(messagesMdData.content).not.toContain("_Usage (");

    // Writing to a file works locally and refuses to overwrite an existing file.
    const outFile = path.join(temp, "review.md");
    const written = await client.run("chat_export", { chat: seededId, file: outFile });
    expect(written.text).toContain(outFile);
    expect(readFileSync(outFile, "utf8")).toBe(mdData.content);
    await expect(client.run("chat_export", { chat: seededId, file: outFile })).rejects.toMatchObject({ body: { code: "conflict" } });
  });

  test("chat_delegate enforces distinct roots, explicit confirmation, permission ceiling, job ownership, live progress, cancellation, branching, and restart recovery", async () => {
    const workerControls = new Map<
      string,
      {
        sink: Parameters<AgentDriver["start"]>[1];
        finish: (text?: string, error?: string) => void;
        askConfirm: (title: string) => Promise<string>;
      }
    >();
    let parentFinish: (() => void) | undefined;
    let workerSeq = 0;

    const masterDriver: AgentDriver = {
      title: "Master",
      plans: true,
      models: async () => [{ id: "master-1", title: "Master 1", default: true }],
      start(_options, sink) {
        return {
          send() {
            parentFinish = () => sink.ended({});
          },
          stop() {
            sink.ended({ stopped: true });
          },
          async close() {},
        };
      },
    };

    const workerDriver: AgentDriver = {
      title: "Worker",
      models: async () => [{ id: "worker-pro", title: "Worker Pro", default: true, efforts: ["low", "high", "persistent"], defaultEffort: "high" }],
      start(options, sink) {
        const key = `${options.cwd}#${++workerSeq}`;
        return {
          send(message) {
            workerControls.set(key, {
              sink,
              finish: (reply = `Done: ${message.text}`, error?: string) => {
                if (!error) {
                  sink.tool("t1", "Edited game.js", "done", "updated", { action: "edit", target: "game.js" });
                  sink.text("a1", reply);
                }
                sink.ended(error ? { error } : {});
              },
              askConfirm: (title: string) => sink.confirm({ title, always: false, explicit: true }),
            });
            sink.tool("t1", "Editing game.js", "running", undefined, { action: "edit", target: "game.js" });
          },
          stop() {
            sink.ended({ stopped: true });
          },
          async close() {},
        };
      },
    };

    let delayNextStop: (() => void) | undefined;
    const delayedStopDriver: AgentDriver = {
      title: "SlowStop",
      models: async () => [{ id: "slow-1", title: "Slow 1", default: true }],
      start(_options, sink) {
        return {
          send(message) {
            workerControls.set(`slow:${message.text}`, {
              sink,
              finish: (reply = `Slow done: ${message.text}`) => {
                sink.text("s1", reply);
                sink.ended({});
              },
              askConfirm: (title: string) => sink.confirm({ title, always: false, explicit: true }),
            });
          },
          stop() {
            delayNextStop = () => sink.ended({ stopped: true });
          },
          async close() {},
        };
      },
    };

    await engine.close();
    const home = path.join(temp, "delegate-home");
    engine = await startEngine({
      home,
      modules: [projectModule(), chatModule({ drivers: { master: masterDriver, worker: workerDriver, slow: delayedStopDriver }, idleMs: 60_000, laterTickMs: 25 })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const seenProjectsChanged: { added?: string[]; removed?: string[] }[] = [];
    const seenHelperEvents: { chat: string; item: string; progress: { state: string; activityTitle?: string } | null }[] = [];
    const sseAbort = new AbortController();
    const sseLoop = (async () => {
      try {
        for await (const event of client.events({ signal: sseAbort.signal })) {
          if (event.type === "projects.changed") seenProjectsChanged.push(event.data as { added?: string[]; removed?: string[] });
          if (event.type === "chat.helper") seenHelperEvents.push(event.data as { chat: string; item: string; progress: { state: string; activityTitle?: string } | null });
        }
      } catch {
        // Expected on abort.
      }
    })();

    try {
      const childA = path.join(temp, "worker-a");
    const childB = path.join(temp, "worker-b");
    const nested = path.join(project, "nested-child");
    const unregistered = path.join(temp, "unregistered-child");
    mkdirSync(unregistered, { recursive: true });
    writeFileSync(path.join(unregistered, "ohmygame.json"), "{}\n");

    await client.run("project_init", {});
    await client.run("project_new", { folder: childA });
    await client.run("project_new", { folder: childB });
    await client.run("project_new", { folder: nested });
    await vi.waitFor(() => expect(seenProjectsChanged.some((e) => e.added?.includes(realpathSync(childA)))).toBe(true));

    const callAs = (entry: string, body: unknown, opts: { chat?: string; cwd?: string } = {}) =>
      fetch(`${engine.url}/v1/call/${entry}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${engine.token}`,
          "content-type": "application/json",
          [CWD_HEADER]: encodeURIComponent(opts.cwd ?? project),
          ...(opts.chat ? { [CHAT_HEADER]: opts.chat } : {}),
        },
        body: JSON.stringify(body),
      });

    // Headerless chat_delegate is rejected cleanly.
    const noChat = await callAs("chat_delegate", { project: childA, agent: "worker", text: "build" });
    expect(noChat.status).toBe(400);

    // Malformed X-OMG-Chat header is rejected consistently.
    const badHeader = await callAs("chat_delegates", {}, { chat: "BAD_UPPER!" });
    expect(badHeader.status).toBe(400);

    // Start parent in bypass mode to verify explicit confirmation AND worker permission capping at auto.
    const parentId = ((await client.run("chat_start", { agent: "master", mode: "bypass" })).data as ChatSummary).id;
    const otherChatId = ((await client.run("chat_start", { agent: "master", mode: "auto" })).data as ChatSummary).id;

    // Plan turn rejects delegation.
    const planTurn = client.run("chat_send", { chat: parentId, text: "plan only", plan: true });
    await vi.waitFor(() => expect(parentFinish).toBeDefined());
    const inPlan = await callAs("chat_delegate", { project: childA, agent: "worker", text: "build" }, { chat: parentId });
    expect(inPlan.status).toBe(400);
    parentFinish!();
    parentFinish = undefined;
    await planTurn;

    // Start a real active parent turn.
    const activeTurn = client.run("chat_send", { chat: parentId, text: "orchestrate" });
    await vi.waitFor(() => expect(parentFinish).toBeDefined());

    // Reject same project, nested project, and unregistered folder.
    expect((await callAs("chat_delegate", { project, agent: "worker", text: "same" }, { chat: parentId })).status).toBe(400);
    expect((await callAs("chat_delegate", { project: nested, agent: "worker", text: "nested" }, { chat: parentId })).status).toBe(400);
    expect((await callAs("chat_delegate", { project: unregistered, agent: "worker", text: "unreg" }, { chat: parentId })).status).toBe(400);

    // Delegation MUST ask explicit human confirmation even when parent is in bypass.
    const declinedPromise = callAs("chat_delegate", { project: childA, agent: "worker", text: "first try" }, { chat: parentId });
    let confirmId: string | undefined;
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] };
      const pending = shown.items.find((i) => i.kind === "confirm" && !i.answer);
      expect(pending).toBeDefined();
      confirmId = pending!.id;
    });
    await client.run("chat_answer", { chat: parentId, question: confirmId!, answer: "no" });
    const declinedRes = await declinedPromise;
    expect(declinedRes.status).toBe(409);

    // Approve delegation into childA (reservation must have been released after decline).
    const launchPromise = callAs(
      "chat_delegate",
      { project: childA, agent: "worker", model: "worker-pro", effort: "persistent", text: "Build prototype A", title: "Prototype A" },
      { chat: parentId },
    );
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] };
      const pending = shown.items.find((i) => i.kind === "confirm" && !i.answer);
      expect(pending).toBeDefined();
      confirmId = pending!.id;
    });
    await client.run("chat_answer", { chat: parentId, question: confirmId!, answer: "yes" });
    const launched = (await (await launchPromise).json()) as { ok: true; result: { data: { chat: string; project: string; jobId: string; itemId: string } } };
    expect(launched.ok).toBe(true);
    const { chat: childChatId, jobId, itemId } = launched.result.data;

    // Worker chat inherits auto (capped from parent bypass) and records parent attribution.
    const childClient = new EngineClient({ url: engine.url, token: engine.token, cwd: childA });
    const childSummary = ((await childClient.run("chat_show", { chat: childChatId })).data as { chat: ChatSummary }).chat;
    expect(childSummary.permission).toBe("auto");
    expect(childSummary.parent).toMatchObject({ chat: parentId, project: realpathSync(project), agent: "master" });

    // Depth-2 delegation from worker is rejected.
    const depth2 = await callAs("chat_delegate", { project: childB, agent: "worker", text: "sub-worker" }, { chat: childChatId, cwd: childA });
    expect(depth2.status).toBe(401);

    // Job ownership isolation: otherChat cannot read, list, or cancel parent's delegated job; parent can.
    const otherGet = await fetch(`${engine.url}/v1/jobs/${jobId}`, {
      headers: { authorization: `Bearer ${engine.token}`, [CHAT_HEADER]: otherChatId, [CWD_HEADER]: encodeURIComponent(project) },
    });
    expect(otherGet.status).toBe(401);
    const otherList = await (await callAs("jobs_list", {}, { chat: otherChatId })).json() as { result: { data: { jobs: { id: string }[] } } };
    expect(otherList.result.data.jobs.some((j) => j.id === jobId)).toBe(false);
    const parentList = await (await callAs("jobs_list", {}, { chat: parentId })).json() as { result: { data: { jobs: { id: string }[] } } };
    expect(parentList.result.data.jobs.some((j) => j.id === jobId)).toBe(true);

    // Parent turn can finish while delegated worker continues running independently!
    parentFinish!();
    parentFinish = undefined;
    await activeTurn;

    const afterParentEnd = ((await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] }).items;
    const helperAfterEnd = afterParentEnd.find((i) => i.id === itemId);
    expect(helperAfterEnd).toMatchObject({
      kind: "tool",
      status: "running",
      step: { action: "helper", helper: { mode: "tracked", delegate: { chat: childChatId, jobId, agent: "worker" } } },
    });

      // Branching while worker is running strips live jobId and running status.
      const { chat: branched } = (await client.run("chat_branch", { chat: parentId })).data as { chat: ChatSummary };
      const branchedItems = ((await client.run("chat_show", { chat: branched.id })).data as { items: ChatItem[] }).items;
      const copiedHelper = branchedItems.find((i) => i.kind === "tool" && i.step?.action === "helper" && i.step.helper?.delegate);
      expect(copiedHelper).toMatchObject({ kind: "tool", status: "done", step: { helper: { outcome: "unknown" } } });
      expect(copiedHelper?.kind === "tool" && copiedHelper.step?.helper?.delegate?.jobId).toBeUndefined();

    // Child asks confirmation → parent receives live `waiting` helper progress!
    await vi.waitFor(() => expect(workerControls.size).toBe(1));
    const workerA = [...workerControls.values()][0]!;
    const childConfirmPromise = workerA.askConfirm("Allow external tool?");
    await vi.waitFor(() => expect(seenHelperEvents.some((e) => e.chat === parentId && e.item === itemId && e.progress?.state === "waiting")).toBe(true));

    // Answer child confirmation as human in child chat, then finish worker.
    const childItems = ((await childClient.run("chat_show", { chat: childChatId })).data as { items: ChatItem[] }).items;
    const childConfirm = childItems.find((i) => i.kind === "confirm" && !i.answer)!;
    await childClient.run("chat_answer", { chat: childChatId, question: childConfirm.id, answer: "yes" });
    expect(await childConfirmPromise).toBe("yes");
    workerA.finish("Prototype A ready");

    // Parent helper item settles independently to done/completed with reply detail.
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] };
      const settled = shown.items.find((i) => i.id === itemId);
      expect(settled).toMatchObject({
        kind: "tool",
        status: "done",
        step: { helper: { outcome: "completed" } },
      });
      expect(settled?.kind === "tool" ? settled.detail : "").toContain("Prototype A ready");
    });

    // chat_delegates returns durable records + compact availableAgents discovery.
    const listed = (await client.run("chat_delegates", { chat: parentId, agents: true })).data as {
      delegates: { chat: string; outcome?: string }[];
      availableAgents?: { id: string; ready: boolean; models?: { id: string; efforts?: string[] }[] }[];
    };
    expect(listed.delegates).toEqual([expect.objectContaining({ chat: childChatId, outcome: "completed" })]);
    expect(listed.availableAgents).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "worker", ready: true, models: [expect.objectContaining({ id: "worker-pro", efforts: ["low", "high", "persistent"] })] })]),
    );

    const childBClient = new EngineClient({ url: engine.url, token: engine.token, cwd: childB });
    const childAClient = new EngineClient({ url: engine.url, token: engine.token, cwd: childA });

    // Lowering parent permission during approval enforces the lower ceiling on the launched worker,
    // and admitting-phase reservation blocks archiving/sending to `existingChild`.
    await client.run("chat_mode", { chat: parentId, mode: "auto" });
    const turn2 = client.run("chat_send", { chat: parentId, text: "launch B" });
    await vi.waitFor(() => expect(parentFinish).toBeDefined());

    // Archive the completed child first to prove continuing an archived delegated child unarchives cleanly without self-conflict.
    await childAClient.run("chat_archive", { chat: childChatId });

    // Schedule a later message in childA while delegating to childA; it must wait until the reservation releases.
    const siblingInA = ((await childAClient.run("chat_start", { agent: "worker" })).data as ChatSummary).id;
    const continueA = callAs("chat_delegate", { project: childA, child: childChatId, agent: "worker", text: "Continue A with lowered ceiling" }, { chat: parentId });
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] };
      const pending = shown.items.find((i) => i.kind === "confirm" && !i.answer);
      expect(pending).toBeDefined();
      confirmId = pending!.id;
    });
    // While admitting: childA (including existingChild itself) cannot be archived, deleted, started, or sent to directly.
    await expect(childAClient.run("chat_delete", { chat: childChatId }, { yes: true })).rejects.toMatchObject({ body: { code: "conflict" } });
    await expect(childAClient.run("chat_start", { agent: "worker" })).rejects.toMatchObject({ body: { code: "conflict" } });
    await expect(childAClient.run("chat_send", { chat: childChatId, text: "sneak in" })).rejects.toMatchObject({ body: { code: "conflict" } });
    // Lower parent permission from auto -> ask BEFORE approving.
    await client.run("chat_mode", { chat: parentId, mode: "ask" });
    await client.run("chat_answer", { chat: parentId, question: confirmId!, answer: "yes" });
    const continuedA = (await (await continueA).json()) as { result: { data: { jobId: string; chat: string } } };
    expect(continuedA.result.data.chat).toBe(childChatId);
    // Child permission must have been clamped down to `ask` (never stale `auto`).
    const childAShown = (await childAClient.run("chat_show", { chat: childChatId })).data as { chat: ChatSummary };
    expect(childAShown.chat.permission).toBe("ask");
    // Schedule a due message (10ms) in siblingInA while childA is reserved; must stay queued past multiple ticks until delegation finishes.
    await childAClient.run("chat_later", { chat: siblingInA, when: "0.01s", text: "deferred until free" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(((await childAClient.run("chat_show", { chat: siblingInA })).data as { later?: unknown[] }).later?.length).toBe(1);
    // Finish continued worker in childA -> reservation releases -> deferred later message dispatches automatically.
    const latestChildAKey = [...workerControls.keys()].filter((k) => k.startsWith(realpathSync(childA))).at(-1)!;
    workerControls.get(latestChildAKey)!.finish("Continued A done");
    await client.job(continuedA.result.data.jobId, 5_000);
    let siblingKey!: string;
    await vi.waitFor(() => {
      const candidate = [...workerControls.keys()].filter((k) => k.startsWith(realpathSync(childA))).at(-1);
      expect(candidate).toBeDefined();
      expect(candidate).not.toBe(latestChildAKey);
      siblingKey = candidate!;
    });
    workerControls.get(siblingKey)!.finish("Deferred message handled");
    await vi.waitFor(async () => {
      const siblingShown = (await childAClient.run("chat_show", { chat: siblingInA })).data as { items: ChatItem[]; later?: unknown[] };
      expect(siblingShown.later ?? []).toHaveLength(0);
      expect(siblingShown.items.some((i) => i.kind === "user" && i.text === "deferred until free")).toBe(true);
    });

    // Launch slow-stopping worker in childB, finish parent turn so parent is idle while worker is active:
    // parent chat_edit must be blocked, and cancelling the job must keep childB reserved until the worker truly stops.
    const launchB = callAs("chat_delegate", { project: childB, agent: "slow", text: "Build prototype B" }, { chat: parentId });
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] };
      const pending = shown.items.find((i) => i.kind === "confirm" && !i.answer);
      expect(pending).toBeDefined();
      confirmId = pending!.id;
    });
    await client.run("chat_answer", { chat: parentId, question: confirmId!, answer: "yes" });
    const startedB = (await (await launchB).json()) as { result: { data: { jobId: string; itemId: string } } };
    await vi.waitFor(() => expect(workerControls.has("slow:Build prototype B")).toBe(true));
    parentFinish!();
    await turn2;
    const parentUserItem = ((await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] }).items.find((i) => i.kind === "user")!;
    await expect(client.run("chat_edit", { chat: parentId, item: parentUserItem.id, text: "rewound while child runs" })).rejects.toMatchObject({ body: { code: "conflict" } });

    await client.cancel(startedB.result.data.jobId);
    await vi.waitFor(() => expect(delayNextStop).toBeDefined());
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: parentId })).data as { items: ChatItem[] };
      const itemB = shown.items.find((i) => i.id === startedB.result.data.itemId);
      expect(itemB).toMatchObject({ kind: "tool", status: "failed", step: { helper: { outcome: "interrupted" } } });
    });
    // Worker has not finished stopping yet: childB must STILL be reserved against concurrent starts/writes.
    await expect(childBClient.run("chat_start", { agent: "worker" })).rejects.toMatchObject({ body: { code: "conflict" } });
    await expect(childBClient.run("chat_send", { agent: "worker", text: "second writer while stopping" })).rejects.toMatchObject({ body: { code: "conflict" } });
    delayNextStop!();
    // Once the cancelled worker actually finishes stopping, childB accepts new work cleanly.
    await vi.waitFor(async () => {
      const ok = await childBClient.run("chat_start", { agent: "worker" });
      expect(ok.data).toBeDefined();
    });

    // Restart reconciliation: a persisted running delegated item with no live job settles to interrupted on load.
    const restartChat = path.join(project, ".ohmygame", "chats", "deadbeef.jsonl");
    writeFileSync(
      restartChat,
      [
        JSON.stringify({ meta: { version: 1, id: "deadbeef", agent: "master", title: "Restarted", createdAt: new Date().toISOString() } }),
        JSON.stringify({
          item: {
            id: "1",
            at: new Date().toISOString(),
            kind: "tool",
            title: "Worker · child",
            status: "running",
            step: { action: "helper", target: "In flight", helper: { mode: "tracked", role: "worker", delegate: { project: childA, chat: childChatId, agent: "worker", jobId: "00000000-0000-4000-8000-000000000099" } } },
          },
        }),
      ].join("\n") + "\n",
    );
      const reloaded = ((await client.run("chat_show", { chat: "deadbeef" })).data as { items: ChatItem[] }).items;
      expect(reloaded[0]).toMatchObject({ kind: "tool", status: "failed", step: { helper: { outcome: "interrupted" } } });
    } finally {
      sseAbort.abort();
      await sseLoop;
    }
  });

  test("usage accounting deduplicates nested branches, excludes zero-spend turns, preserves default-model attribution, keeps duration monotonic, estimates unpriced subtotals, and recovers pendingUsage once", async () => {
    // 1. Nested branch dedup (warm + cold reads) while keeping single-chat usage intact.
    const first = await send("count one");
    const firstUsageItem = first.items.find((item) => item.kind === "usage")!;
    const branch1 = (await client.run("chat_branch", { chat: first.chat.id, item: firstUsageItem.id })).data as { chat: ChatSummary };
    const branch1Shown = (await client.run("chat_show", { chat: branch1.chat.id })).data as { items: ChatItem[]; usage?: { turns: number } };
    expect(branch1Shown.items.some((item) => item.kind === "usage" && item.inherited === true)).toBe(true);
    expect(branch1Shown.usage?.turns).toBe(1);
    const branch1UsageItem = branch1Shown.items.find((item) => item.kind === "usage")!;
    const branch2 = (await client.run("chat_branch", { chat: branch1.chat.id, item: branch1UsageItem.id })).data as { chat: ChatSummary };
    await client.run("chat_send", { chat: branch2.chat.id, text: "count two" });

    // Warm read (chatFileCache populated) vs cold read (projection cache after forgetProjectChats) must agree: 2 turns total, not 4.
    const warmRows = usageRows([project], "UTC");
    expect(warmRows.reduce((sum, row) => sum + row.turns, 0)).toBe(2);
    expect(warmRows.reduce((sum, row) => sum + row.input, 0)).toBe(3000);
    forgetProjectChats(project);
    const coldRows = usageRows([project], "UTC");
    expect(coldRows).toEqual(warmRows);

    // 2. Zero-spend (context-only) items are ignored by both usageRows and chatUsage, while still closing timing windows.
    createChat(project, { id: "zero1", agent: "fake", title: "Zero", createdAt: "2026-12-06T10:00:00.000Z" });
    appendItem(project, "zero1", { id: "1", at: "2026-12-06T10:00:00.000Z", kind: "user", text: "ctx only" });
    appendItem(project, "zero1", { id: "2", at: "2026-12-06T10:00:05.000Z", kind: "usage", agent: "fake", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, context: { used: 5000, window: 200_000 } } });
    expect(chatUsage(readChat(project, "zero1")!.items)).toBeUndefined();
    expect(usageRows([project], "UTC").filter((row) => row.date === "2026-12-06")).toEqual([]);

    // 3. Default-model attribution stays "" when chat later switches model/agent, while legacy items without `agent` keep fallback.
    createChat(project, { id: "attr1", agent: "codex", model: "gpt-6.3-astra", title: "Attr", createdAt: "2026-12-07T10:00:00.000Z" });
    const spent = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 };
    appendItem(project, "attr1", { id: "1", at: "2026-12-07T10:00:00.000Z", kind: "usage", agent: "claude", usage: spent });
    appendItem(project, "attr1", { id: "2", at: "2026-12-07T10:01:00.000Z", kind: "usage", agent: "codex", model: "gpt-6.3-astra", usage: spent });
    createChat(project, { id: "leg1", agent: "claude", model: "sonnet-old", title: "Legacy", createdAt: "2026-12-07T10:02:00.000Z" });
    appendItem(project, "leg1", { id: "1", at: "2026-12-07T10:02:00.000Z", kind: "usage", usage: spent });
    appendItem(project, "leg1", { id: "2", at: "2026-12-07T10:03:00.000Z", kind: "usage", model: "opus-old", usage: spent });
    expect(
      usageRows([project], "UTC")
        .filter((row) => row.date === "2026-12-07")
        .map((row) => [row.agent, row.model, row.turns])
        .sort(),
    ).toEqual([
      ["claude", "", 1],
      ["claude", "opus-old", 1],
      ["claude", "sonnet-old", 1],
      ["codex", "gpt-6.3-astra", 1],
    ]);

    // 4. Monotonic duration: answeredAt preserves post-approval tool execution, handles steers/overlapping confirms, async questions, and legacy confirms.
    createChat(project, { id: "dur1", agent: "fake", model: "m-dur", title: "Duration", createdAt: "2026-12-08T10:00:00.000Z" });
    const t = (sec: number) => new Date(Date.parse("2026-12-08T10:00:00.000Z") + sec * 1000).toISOString();
    // 4a. Confirm at 10s answered at 50s, steer at 20s, finish at 60s -> 10s + 10s = 20s.
    appendItem(project, "dur1", { id: "1", at: t(0), kind: "user", text: "a" });
    appendItem(project, "dur1", { id: "2", at: t(10), kind: "confirm", title: "Run?", always: false, answer: "yes", answeredAt: t(50) });
    appendItem(project, "dur1", { id: "3", at: t(20), kind: "user", text: "steer", steered: true });
    appendItem(project, "dur1", { id: "4", at: t(60), kind: "agent", text: "done" });
    appendItem(project, "dur1", { id: "5", at: t(60), kind: "usage", agent: "fake", model: "m-steer", usage: spent });
    // 4b. Overlapping confirms: 10..50 and 15..30, finish at 60s -> 20s.
    appendItem(project, "dur1", { id: "6", at: t(100), kind: "user", text: "b" });
    appendItem(project, "dur1", { id: "7", at: t(110), kind: "confirm", title: "C1", always: false, answer: "yes", answeredAt: t(150) });
    appendItem(project, "dur1", { id: "8", at: t(115), kind: "confirm", title: "C2", always: false, answer: "yes", answeredAt: t(130) });
    appendItem(project, "dur1", { id: "9", at: t(160), kind: "usage", agent: "fake", model: "m-overlap", usage: spent });
    // 4c. Async question (10..50) does not pause the clock -> 60s.
    appendItem(project, "dur1", { id: "10", at: t(200), kind: "user", text: "c" });
    appendItem(project, "dur1", { id: "11", at: t(210), kind: "questions", questions: [], async: true, answeredAt: t(250), answers: {} });
    appendItem(project, "dur1", { id: "12", at: t(260), kind: "usage", agent: "fake", model: "m-async", usage: spent });
    // 4d. Legacy confirm without answeredAt + steer at 20s does not clear waiting -> 20s.
    appendItem(project, "dur1", { id: "13", at: t(300), kind: "user", text: "d" });
    appendItem(project, "dur1", { id: "14", at: t(310), kind: "confirm", title: "Legacy?", always: false, answer: "yes" });
    appendItem(project, "dur1", { id: "15", at: t(320), kind: "user", text: "steer", steered: true });
    appendItem(project, "dur1", { id: "16", at: t(350), kind: "agent", text: "resumed" });
    appendItem(project, "dur1", { id: "17", at: t(360), kind: "usage", agent: "fake", model: "m-legacy", usage: spent });

    expect(
      usageRows([project], "UTC")
        .filter((row) => row.date === "2026-12-08")
        .map((row) => [row.model, row.durationMs])
        .sort(),
    ).toEqual([
      ["m-async", 60_000],
      ["m-legacy", 20_000],
      ["m-overlap", 20_000],
      ["m-steer", 20_000],
    ]);

    // 5. Mixed reported + unpriced turns in the same daily row estimate only the unpriced subtotal (respecting explicit costUsd: 0).
    createChat(project, { id: "mix1", agent: "fake", model: "claude-sonnet-4-5", title: "Mixed", createdAt: "2026-12-09T10:00:00.000Z" });
    appendItem(project, "mix1", { id: "1", at: "2026-12-09T10:00:00.000Z", kind: "usage", agent: "fake", model: "claude-sonnet-4-5", usage: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 } });
    appendItem(project, "mix1", { id: "2", at: "2026-12-09T10:01:00.000Z", kind: "usage", agent: "fake", model: "claude-sonnet-4-5", usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } });
    appendItem(project, "mix1", { id: "3", at: "2026-12-09T10:02:00.000Z", kind: "usage", agent: "fake", model: "claude-sonnet-4-5", usage: { input: 500_000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 } });
    const { createServer } = await import("node:http");
    const catalog = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ anthropic: { models: { "claude-sonnet-4-5": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } } }));
    });
    await new Promise<void>((resolve) => catalog.listen(0, "127.0.0.1", resolve));
    const prevUrl = process.env.OMG_MODELS_DEV_URL;
    try {
      const address = catalog.address() as { port: number };
      process.env.OMG_MODELS_DEV_URL = `http://127.0.0.1:${address.port}/api.json`;
      await client.run("project_init", {});
      // Add an unpriced default-model turn and a cost-only turn in project, plus a second project, an unregistered folder,
      // a missing registered project, and a Skill Studio with legacy sandbox media attribution.
      createChat(project, { id: "cov1", agent: "fake", title: "Coverage", createdAt: "2026-12-10T10:00:00.000Z" });
      appendItem(project, "cov1", { id: "1", at: "2026-12-10T10:00:00.000Z", kind: "usage", agent: "fake", usage: { input: 2000, output: 100, cacheRead: 0, cacheWrite: 0 } });
      appendItem(project, "cov1", { id: "2", at: "2026-12-10T10:01:00.000Z", kind: "usage", agent: "fake", model: "cost-only", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.05 } });
      const projectB = path.join(temp, "other-game");
      mkdirSync(projectB, { recursive: true });
      await new EngineClient({ url: engine.url, token: engine.token, cwd: projectB }).run("project_init", {});
      createChat(projectB, { id: "b1", agent: "fake", model: "claude-sonnet-4-5", title: "Other", createdAt: "2026-12-10T11:00:00.000Z" });
      appendItem(projectB, "b1", { id: "1", at: "2026-12-10T11:00:00.000Z", kind: "usage", agent: "fake", model: "claude-sonnet-4-5", usage: { input: 10_000, output: 500, cacheRead: 0, cacheWrite: 0, costUsd: 0.25 } });
      const studio = path.join(temp, "my-skill-studio");
      const sandbox = path.join(studio, "sandbox");
      mkdirSync(path.join(studio, "skills"), { recursive: true });
      mkdirSync(sandbox, { recursive: true });
      writeFileSync(path.join(studio, "ohmygame.json"), `${JSON.stringify({ skill: "skills", title: "Studio Demo" })}\n`);
      writeFileSync(path.join(sandbox, "ohmygame.json"), `${JSON.stringify({ sandbox: true })}\n`);
      await new EngineClient({ url: engine.url, token: engine.token, cwd: studio }).run("project_init", {});
      const homeDir = path.join(temp, "home");
      recordMediaUsage(homeDir, { at: "2026-12-10T12:00:00.000Z", project, media: "image", model: "openai/gpt-image-1", durationMs: 2500 });
      recordMediaUsage(homeDir, { at: "2026-12-10T12:05:00.000Z", project: projectB, media: "audio", model: "elevenlabs/sfx", durationMs: 1200 });
      recordMediaUsage(homeDir, { at: "2026-12-10T12:10:00.000Z", project: sandbox, media: "image", model: "openai/gpt-image-1", durationMs: 3100 });

      type StatsData = {
        rows: { date: string; project: string; model: string; costUsd: number; turns: number; pricing: { reportedTurns: number; estimatedTurns: number; unpricedTurns: number } }[];
        mediaRows: { date: string; project: string; media: string; model: string; count: number }[];
        projects: { root: string; name: string }[];
      };
      const globalResult = await client.run("usage_stats", { timeZone: "UTC", days: 0 });
      const stats = globalResult.data as StatsData;
      const mixedRow = stats.rows.find((row) => row.date === "2026-12-09" && row.model === "claude-sonnet-4-5");
      expect(mixedRow).toMatchObject({ turns: 3, costUsd: 3.5, pricing: { reportedTurns: 2, estimatedTurns: 1, unpricedTurns: 0 } });
      expect(stats.rows.find((row) => row.date === "2026-12-10" && row.project === project && row.model === "")?.pricing).toEqual({
        reportedTurns: 0,
        estimatedTurns: 0,
        unpricedTurns: 1,
      });
      expect(stats.rows.find((row) => row.date === "2026-12-10" && row.project === project && row.model === "cost-only")).toMatchObject({
        turns: 1,
        costUsd: 0.05,
        pricing: { reportedTurns: 1, estimatedTurns: 0, unpricedTurns: 0 },
      });
      // Every row preserves the pricing coverage invariant.
      for (const row of stats.rows) {
        expect(row.pricing.reportedTurns + row.pricing.estimatedTurns + row.pricing.unpricedTurns).toBe(row.turns);
      }

      // Scoped query via relative `.` inside a subdirectory matches global filtered to `project`, and omits `By project:` in text.
      const subDir = path.join(project, "src", "nested");
      mkdirSync(subDir, { recursive: true });
      const subClient = new EngineClient({ url: engine.url, token: engine.token, cwd: subDir });
      const scopedResult = await subClient.run("usage_stats", { project: ".", timeZone: "UTC", days: 0 });
      const scoped = scopedResult.data as StatsData;
      expect(scoped.projects).toEqual([{ root: project, name: "game" }]);
      expect(scoped.rows).toEqual(stats.rows.filter((row) => row.project === project));
      expect(scoped.mediaRows).toEqual(stats.mediaRows.filter((row) => row.project === project));
      expect(scopedResult.text).toContain("game · All time:");
      expect(scopedResult.text).toContain("turns priced)");
      expect(scopedResult.text).not.toContain("By project:");

      // Skill Studio sandbox media normalizes onto the parent Studio both globally and when querying studio or sandbox directly.
      expect(stats.mediaRows.find((row) => row.project === studio)).toMatchObject({ media: "image", count: 1 });
      expect(stats.mediaRows.some((row) => row.project === sandbox)).toBe(false);
      const studioFromSandbox = (await client.run("usage_stats", { project: sandbox, timeZone: "UTC", days: 0 })).data as StatsData;
      expect(studioFromSandbox.projects).toEqual([{ root: studio, name: "Studio Demo" }]);
      expect(studioFromSandbox.mediaRows).toEqual([{ date: "2026-12-10", project: studio, media: "image", model: "openai/gpt-image-1", count: 1, durationMs: 3100 }]);

      // Unregistered, missing, and missing nested projects fail closed instead of falling back to global or a parent project.
      const unregistered = path.join(temp, "not-registered");
      mkdirSync(unregistered, { recursive: true });
      await expect(client.run("usage_stats", { project: unregistered })).rejects.toThrow(/isn't on the projects list/);
      const gone = path.join(temp, "gone-game");
      mkdirSync(gone, { recursive: true });
      await new EngineClient({ url: engine.url, token: engine.token, cwd: gone }).run("project_init", {});
      rmSync(gone, { recursive: true, force: true });
      await expect(client.run("usage_stats", { project: gone })).rejects.toThrow(/isn't on disk anymore/);
      const nestedGone = path.join(project, "nested-gone");
      mkdirSync(nestedGone, { recursive: true });
      writeFileSync(path.join(nestedGone, "ohmygame.json"), "{}\n");
      await new EngineClient({ url: engine.url, token: engine.token, cwd: nestedGone }).run("project_init", {});
      rmSync(path.join(nestedGone, "ohmygame.json"));
      await expect(client.run("usage_stats", { project: nestedGone })).rejects.toThrow(/isn't on disk anymore/);
      rmSync(nestedGone, { recursive: true, force: true });

      // Cost-only dates count as active days consistently in describeUsageRows.
      const costOnlyDayText = describeUsageRows(
        [
          { date: "2026-12-01", project, agent: "fake", model: "m1", input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, costUsd: 0.01, turns: 1, durationMs: 60_000, pricing: { reportedTurns: 1, estimatedTurns: 0, unpricedTurns: 0 } },
          { date: "2026-12-02", project, agent: "fake", model: "cost-only", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.05, turns: 1, durationMs: 60_000, pricing: { reportedTurns: 1, estimatedTurns: 0, unpricedTurns: 0 } },
        ],
        0,
        "2026-12-02",
        { [project]: "game" },
        { fake: "Fake" },
        [],
        { projectName: "game" },
      );
      expect(costOnlyDayText).toContain("on 2 days;");
    } finally {
      if (prevUrl === undefined) delete process.env.OMG_MODELS_DEV_URL;
      else process.env.OMG_MODELS_DEV_URL = prevUrl;
      await new Promise<void>((resolve) => catalog.close(() => resolve()));
    }

    // 6. Force-stopped (including sync ended() inside stop()) and unexpectedly-exited turns recover pendingUsage() at most once.
    await engine.close();
    let mode: "hang" | "sync-stop-end" | "exit" = "hang";
    let stopCalls = 0;
    let pending: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined;
    const partialDriver: AgentDriver = {
      title: "Partial",
      models: async () => [],
      start: (_start, sink) => ({
        send: () => {
          stopCalls = 0;
          pending = { input: 777, output: 33, cacheRead: 0, cacheWrite: 0 };
          sink.text("t1", "working");
          if (mode === "exit") {
            setTimeout(() => {
              sink.exited("crashed mid-turn");
              // Late ended() after exited() must never double-record usage.
              sink.ended({ usage: pending });
            }, 30);
          }
        },
        stop: () => {
          stopCalls++;
          // During #closeAgent's second stop() call, synchronously emit ended() to prove pendingUsage never double-records.
          if (mode === "sync-stop-end" && stopCalls === 2) sink.ended({ stopped: true, usage: pending });
        },
        pendingUsage: () => pending,
        close: async () => {},
      }),
    };
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), previewModule(), chatModule({ drivers: { partial: partialDriver }, stopForceMs: 100 })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
    const partialChat = ((await client.run("chat_start", { agent: "partial" })).data as ChatSummary).id;

    const hungJob = await client.call("chat_send", { chat: partialChat, text: "hang me" }, { wait: 0 });
    expect("job" in hungJob).toBe(true);
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: partialChat })).data as { items: ChatItem[] };
      expect(shown.items.some((item) => item.kind === "agent")).toBe(true);
    });
    await client.run("chat_stop", { chat: partialChat });
    await client.job((hungJob as { job: JobState }).job.id, 5_000);
    const afterHang = (await client.run("chat_show", { chat: partialChat })).data as { items: ChatItem[] };
    expect(afterHang.items.filter((item) => item.kind === "usage")).toHaveLength(1);
    expect(afterHang.items.find((item) => item.kind === "usage")).toMatchObject({ usage: { input: 777, output: 33 } });

    mode = "sync-stop-end";
    const syncJob = await client.call("chat_send", { chat: partialChat, text: "sync stop" }, { wait: 0 });
    expect("job" in syncJob).toBe(true);
    await vi.waitFor(async () => {
      const shown = (await client.run("chat_show", { chat: partialChat })).data as { items: ChatItem[] };
      expect(shown.items.filter((item) => item.kind === "agent").length).toBeGreaterThanOrEqual(2);
    });
    await client.run("chat_stop", { chat: partialChat });
    await client.job((syncJob as { job: JobState }).job.id, 5_000);
    const afterSyncStop = (await client.run("chat_show", { chat: partialChat })).data as { items: ChatItem[] };
    expect(afterSyncStop.items.filter((item) => item.kind === "usage")).toHaveLength(2);

    mode = "exit";
    const crashed = (await client.run("chat_send", { chat: partialChat, text: "crash me" })).data as Turn;
    expect(crashed.items.some((item) => item.kind === "note" && item.about === "error")).toBe(true);
    const afterExit = (await client.run("chat_show", { chat: partialChat })).data as { items: ChatItem[] };
    expect(afterExit.items.filter((item) => item.kind === "usage")).toHaveLength(3);
  });

  test("chat_start persists initial effort/speed and chat.changed tracks live effort/model/speed updates without premature queued mutation", async () => {
    // Prime cached models so checkTurnOptions validates effort/speed on chat_start.
    await client.run("chat_models", { agent: "fake" });
    expect(await failure(client.run("chat_start", { agent: "fake", model: "fake-small", effort: "high" }))).toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("Fake Small has no effort levels"),
    });

    // Starting a chat with effort persists it immediately in chat_start, chat.changed, chat_show, and chats before any turn runs.
    const started = (await client.run("chat_start", { agent: "fake", model: "fake-large", effort: "high" })).data as ChatSummary;
    expect(started).toMatchObject({ agent: "fake", model: "fake-large", effort: "high" });
    expect(((await client.run("chat_show", { chat: started.id })).data as { chat: ChatSummary }).chat).toMatchObject({
      model: "fake-large",
      effort: "high",
    });
    expect(((await client.run("chats")).data as { chats: ChatSummary[] }).chats.find((each) => each.id === started.id)).toMatchObject({
      model: "fake-large",
      effort: "high",
    });
    // Starting with effort="default" normalizes to absent (agent's own default).
    const defaultStarted = (await client.run("chat_start", { agent: "fake", model: "fake-large", effort: "default" })).data as ChatSummary;
    expect(defaultStarted.effort).toBeUndefined();

    // First turn on started chat runs at its initial effort without emitting a duplicate chat.changed.
    const firstTurn = await send("what effort", { chat: started.id });
    expect(texts(firstTurn.items).at(-1)).toBe("agent:Effort: high");

    // Changing effort emits chat.changed with the new effort, and resetting to "default" emits chat.changed omitting effort.
    const lowered = await send("what effort", { chat: started.id, effort: "low" });
    expect(texts(lowered.items).at(-1)).toBe("agent:Effort: low");
    expect(lowered.chat.effort).toBe("low");
    const reset = await send("what effort", { chat: started.id, effort: "default" });
    expect(texts(reset.items).at(-1)).toBe("agent:Effort: its own");
    expect(reset.chat.effort).toBeUndefined();

    // While a slow turn is running, queuing a second turn with a new effort keeps Turn 1's effort on chat.meta
    // while carrying the queued override on ChatQueued, and emits chat.changed BEFORE chat.queue clears the item.
    const slowJob = await sendLater("slow please", { chat: started.id });
    await slowReplying();
    const queuedJob = await sendLater("what effort", { chat: started.id, effort: "high" });
    await eventsUntil((event) => event.type === "chat.queue" && ((event.data as { queued: unknown[] }).queued.length === 1));
    const whileQueued = ((await client.run("chat_show", { chat: started.id })).data as { chat: ChatSummary }).chat;
    expect(whileQueued.effort).toBeUndefined();
    expect(whileQueued.queued).toMatchObject([{ text: "what effort", effort: "high" }]);
    await client.run("chat_stop", { chat: started.id });
    await finished(slowJob);
    const queuedResult = await finished(queuedJob);
    expect(queuedResult.text).toBe("Fake agent: Effort: high");
    expect(((await client.run("chat_show", { chat: started.id })).data as { chat: ChatSummary }).chat.effort).toBe("high");

    let seenHigh = 0;
    const allChatEvents = await eventsUntil((event) => {
      if (event.type === "chat.changed") {
        const data = event.data as { chat: string; summary?: ChatSummary };
        if (data.chat === started.id && data.summary?.effort === "high") seenHigh += 1;
        return false;
      }
      return seenHigh === 2 && event.type === "chat.queue" && (event.data as { chat: string; queued: unknown[] }).chat === started.id && (event.data as { queued: unknown[] }).queued.length === 0;
    });
    const changedSummaries = allChatEvents
      .filter((event) => event.type === "chat.changed" && (event.data as { chat: string }).chat === started.id)
      .map((event) => ({
        model: (event.data as { summary?: ChatSummary }).summary?.model,
        effort: (event.data as { summary?: ChatSummary }).summary?.effort,
      }));
    // Sequence: chat_start ("high") -> lowered ("low") -> reset (undefined) -> queued Turn 2 start ("high").
    expect(changedSummaries).toEqual([
      { model: "fake-large", effort: "high" },
      { model: "fake-large", effort: "low" },
      { model: "fake-large", effort: undefined },
      { model: "fake-large", effort: "high" },
    ]);
    // On queued handoff, chat.changed (effort: "high") must precede chat.queue ([]) so clients never observe a gap.
    const handoffChangedIdx = allChatEvents.findLastIndex(
      (event) => event.type === "chat.changed" && (event.data as { chat: string; summary?: ChatSummary }).chat === started.id && (event.data as { summary?: ChatSummary }).summary?.effort === "high",
    );
    const handoffQueueClearIdx = allChatEvents.findLastIndex(
      (event) => event.type === "chat.queue" && (event.data as { chat: string; queued: unknown[] }).chat === started.id && (event.data as { queued: unknown[] }).queued.length === 0,
    );
    expect(handoffChangedIdx).toBeGreaterThan(-1);
    expect(handoffQueueClearIdx).toBeGreaterThan(handoffChangedIdx);

    // Speed tier coverage: chat_start validates & persists initial speed, chat.changed tracks speed set/reset, and ChatQueued carries speed.
    await engine.close();
    const speedDriver: AgentDriver = {
      title: "Speed agent",
      models: async () => [
        { id: "fast-model", title: "Fast Model", default: true, efforts: ["low", "high"], defaultEffort: "low", speeds: [{ id: "priority", label: "Fast" }] },
        { id: "plain-model", title: "Plain Model" },
      ],
      start: (_start, sink) => {
        let turn = 0;
        return {
          send: (message) => {
            sink.text(`t${++turn}`, `effort=${message.effort ?? "own"} speed=${message.speed ?? "own"}`);
            sink.ended({});
          },
          stop: () => {},
          close: async () => {},
        };
      },
    };
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), previewModule(), chatModule({ drivers: { speedy: speedDriver } })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
    await client.run("chat_models", { agent: "speedy" });
    expect(await failure(client.run("chat_start", { agent: "speedy", model: "plain-model", speed: "priority" }))).toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("Plain Model has no speed tiers"),
    });
    const speedChat = (await client.run("chat_start", { agent: "speedy", model: "fast-model", effort: "high", speed: "priority" })).data as ChatSummary;
    expect(speedChat).toMatchObject({ model: "fast-model", effort: "high", speed: "priority" });
    const speedTurn1 = await send("go", { chat: speedChat.id });
    expect(texts(speedTurn1.items).at(-1)).toBe("agent:effort=high speed=priority");
    const speedReset = await send("reset speed", { chat: speedChat.id, speed: "default" });
    expect(texts(speedReset.items).at(-1)).toBe("agent:effort=high speed=own");
    expect(speedReset.chat.speed).toBeUndefined();
    expect(speedReset.chat.effort).toBe("high");
    const speedEvents = (
      await eventsUntil(
        (event) =>
          event.type === "chat.changed" &&
          (event.data as { chat: string; summary?: ChatSummary }).chat === speedChat.id &&
          (event.data as { summary?: ChatSummary }).summary?.speed === undefined,
      )
    )
      .filter((event) => event.type === "chat.changed" && (event.data as { chat: string }).chat === speedChat.id)
      .map((event) => ({
        effort: (event.data as { summary?: ChatSummary }).summary?.effort,
        speed: (event.data as { summary?: ChatSummary }).summary?.speed,
      }));
    expect(speedEvents).toEqual([
      { effort: "high", speed: "priority" },
      { effort: "high", speed: undefined },
    ]);
  });

  test("all three chat_send paths emit job.progress after persistence and chat_show returns { boot, event }", async () => {
    await engine.close();
    let releaseTurn!: () => void;
    let turnStarted!: () => void;
    const onTurnStarted = new Promise<void>((resolve) => (turnStarted = resolve));
    const gate = new Promise<void>((resolve) => (releaseTurn = resolve));
    const steerDriver: AgentDriver = {
      title: "Steerable agent",
      steers: true,
      models: async () => [{ id: "m1", title: "Model 1", default: true }],
      start: (_start, sink) => {
        let turn = 0;
        return {
          send: (message) => {
            const current = ++turn;
            if (current === 1) {
              turnStarted();
              void gate.then(() => {
                sink.text("r1", `done:${message.text}`);
                sink.ended({});
              });
            } else {
              sink.text(`r${current}`, `done:${message.text}`);
              sink.ended({});
            }
          },
          steer: async (_message, onAccepted) => {
            onAccepted?.();
            return true;
          },
          stop: () => {},
          close: async () => {},
        };
      },
    };
    engine = await startEngine({
      home: path.join(temp, "home"),
      modules: [projectModule(), previewModule(), chatModule({ drivers: { steerable: steerDriver } })],
    });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });

    const allEvents: EngineEvent[] = [];
    const controller = new AbortController();
    const listening = (async () => {
      for await (const event of client.events({ signal: controller.signal })) {
        allEvents.push(event);
      }
    })();
    try {
      // 1. Idle turn path (`#run`): user item + working status precede `job.progress(job1)`.
      const job1 = await sendLater("first turn");
      await onTurnStarted;
      await expect
        .poll(() => allEvents.some((e) => e.type === "job.progress" && (e.data as { id?: string }).id === job1.id), { timeout: 3_000 })
        .toBe(true);
      const user1Idx = allEvents.findIndex(
        (e) => e.type === "chat.item" && (e.data as { item?: ChatItem }).item?.kind === "user" && ((e.data as { item: Extract<ChatItem, { kind: "user" }> }).item.text === "first turn"),
      );
      const workingIdx = allEvents.findIndex((e) => e.type === "chat.status" && (e.data as { status?: string }).status === "working");
      const progress1Idx = allEvents.findIndex((e) => e.type === "job.progress" && (e.data as { id?: string }).id === job1.id);
      expect(user1Idx).toBeGreaterThan(-1);
      expect(workingIdx).toBeGreaterThan(user1Idx);
      expect(progress1Idx).toBeGreaterThan(workingIdx);
      expect((allEvents[progress1Idx]!.data as { progress?: { message?: string } }).progress?.message).toBe("Sent.");

      const show1 = (await client.run("chat_show")).data as { chat: ChatSummary; items: ChatItem[]; boot?: string; event?: number };
      expect(show1.boot).toMatch(/^[0-9a-f]{12}$/);
      expect(typeof show1.event).toBe("number");
      expect(show1.event!).toBeGreaterThanOrEqual(allEvents[progress1Idx]!.id);
      const job1State = await client.job(job1.id, 0);
      expect("job" in job1State && job1State.job.progress?.message).toBe("Sent.");

      // 2. Queued path (`#wait`): `chat.queue` precedes `job.progress(job2)`.
      const job2 = await sendLater("queued turn", { chat: show1.chat.id });
      await expect
        .poll(() => allEvents.some((e) => e.type === "job.progress" && (e.data as { id?: string }).id === job2.id), { timeout: 3_000 })
        .toBe(true);
      const queueIdx = allEvents.findIndex(
        (e) => e.type === "chat.queue" && (e.data as { queued?: { text: string }[] }).queued?.some((q) => q.text === "queued turn"),
      );
      const progress2Idx = allEvents.findIndex((e) => e.type === "job.progress" && (e.data as { id?: string }).id === job2.id);
      expect(queueIdx).toBeGreaterThan(-1);
      expect(progress2Idx).toBeGreaterThan(queueIdx);

      // 3. Steered path (`#trySteer` via `--now`): steered `chat.item` precedes `job.progress(job3)`.
      const job3 = await sendLater("steered turn", { chat: show1.chat.id, now: true });
      await expect
        .poll(() => allEvents.some((e) => e.type === "job.progress" && (e.data as { id?: string }).id === job3.id), { timeout: 3_000 })
        .toBe(true);
      const steeredIdx = allEvents.findIndex(
        (e) =>
          e.type === "chat.item" &&
          (e.data as { item?: ChatItem }).item?.kind === "user" &&
          (e.data as { item: Extract<ChatItem, { kind: "user" }> }).item.text === "steered turn" &&
          (e.data as { item: Extract<ChatItem, { kind: "user" }> }).item.steered === true,
      );
      const progress3Idx = allEvents.findIndex((e) => e.type === "job.progress" && (e.data as { id?: string }).id === job3.id);
      expect(steeredIdx).toBeGreaterThan(-1);
      expect(progress3Idx).toBeGreaterThan(steeredIdx);

      const show2 = (await client.run("chat_show", { chat: show1.chat.id })).data as { boot?: string; event?: number };
      expect(show2.boot).toBe(show1.boot);
      expect(show2.event!).toBeGreaterThanOrEqual(allEvents[progress3Idx]!.id);

      releaseTurn();
      expect((await finished(job1)).status).toBe("succeeded");
      expect((await finished(job3)).status).toBe("succeeded");
      expect((await finished(job2)).status).toBe("succeeded");

      // 4. `chat_edit` also flows through `#run` and emits `job.progress("Sent.")` after the edited user item + `working`.
      const beforeEditLen = allEvents.length;
      const editResp = await client.call("chat_edit", { chat: show1.chat.id, item: "1", text: "edited turn" }, { wait: 0 });
      if (!("job" in editResp)) throw new Error(`Expected edit job, got ${JSON.stringify(editResp)}`);
      await expect
        .poll(() => allEvents.slice(beforeEditLen).some((e) => e.type === "job.progress" && (e.data as { id?: string }).id === editResp.job.id), { timeout: 3_000 })
        .toBe(true);
      const editEvents = allEvents.slice(beforeEditLen);
      const editedUserIdx = editEvents.findIndex(
        (e) => e.type === "chat.item" && (e.data as { item?: ChatItem }).item?.kind === "user" && (e.data as { item: Extract<ChatItem, { kind: "user" }> }).item.text === "edited turn",
      );
      const editedProgressIdx = editEvents.findIndex((e) => e.type === "job.progress" && (e.data as { id?: string }).id === editResp.job.id);
      expect(editedUserIdx).toBeGreaterThan(-1);
      expect(editedProgressIdx).toBeGreaterThan(editedUserIdx);
      expect((await finished(editResp.job)).status).toBe("succeeded");

      // 5. Non-steering `--now` fallback queues at front and emits `job.progress` after `chat.queue`.
      controller.abort();
      await listening.catch(() => {});
      await engine.close();
      await start();
      const nonSteerEvents: EngineEvent[] = [];
      const nonSteerAbort = new AbortController();
      const nonSteerListening = (async () => {
        for await (const event of client.events({ signal: nonSteerAbort.signal })) nonSteerEvents.push(event);
      })();
      try {
        const slowJob = await sendLater("slow please", { agent: "fake" });
        await expect.poll(() => nonSteerEvents.some((e) => e.type === "job.progress" && (e.data as { id?: string }).id === slowJob.id), { timeout: 3_000 }).toBe(true);
        const cutJob = await sendLater("cut in fallback", { now: true });
        await expect.poll(() => nonSteerEvents.some((e) => e.type === "job.progress" && (e.data as { id?: string }).id === cutJob.id), { timeout: 3_000 }).toBe(true);
        const cutQueueIdx = nonSteerEvents.findIndex(
          (e) => e.type === "chat.queue" && (e.data as { queued?: { text: string }[] }).queued?.some((q) => q.text === "cut in fallback"),
        );
        const cutProgressIdx = nonSteerEvents.findIndex((e) => e.type === "job.progress" && (e.data as { id?: string }).id === cutJob.id);
        expect(cutQueueIdx).toBeGreaterThan(-1);
        expect(cutProgressIdx).toBeGreaterThan(cutQueueIdx);
        expect((nonSteerEvents[cutProgressIdx]!.data as { progress?: { message?: string } }).progress?.message).toContain("Stopping the turn;");
        expect((await finished(slowJob)).status).toBe("succeeded");
        expect((await finished(cutJob)).status).toBe("succeeded");
      } finally {
        nonSteerAbort.abort();
        await nonSteerListening.catch(() => {});
      }
    } finally {
      releaseTurn();
      controller.abort();
      await listening.catch(() => {});
    }
  });
});
