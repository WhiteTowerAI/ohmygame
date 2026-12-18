// Chats (M6): entries, events and the record in .ohmygame/chats/, driven by the scripted fake agent.
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { chatModule, EngineError, defineEntry, fakeDriver, previewModule, projectModule, startEngine, Type, type AgentDriver, type RunningEngine } from "../packages/engine/src/index.ts";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import { producedMediaFiles, reconcileMediaFiles } from "../packages/engine/src/chat/chats.ts";
import { laterTime } from "../packages/engine/src/chat/later.ts";
import { appendItem, createChat } from "../packages/engine/src/chat/store.ts";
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
    expect(turn.chat).toMatchObject({ agent: "fake", title: "hello there", status: "idle", project });
    expect(texts(turn.items)).toEqual(["user:hello there", "agent:You said: hello there"]);

    // Everything a frontend needs to follow along: the item appears, its text streams in, then it is complete.
    let replied = false;
    const events = await eventsUntil((event) => (replied ||= itemOf("agent")(event)) && status("idle")(event));
    const shapes = events.map((event) => {
      const data = event.data as { item?: ChatItem | string; text?: string; status?: string };
      if (event.type === "chat.delta") return `delta:${data.text}`;
      if (event.type === "chat.status") return `status:${data.status}`;
      const item = data.item as ChatItem;
      return `item:${texts([item])[0]}`;
    });
    expect(shapes).toEqual([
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

    const list = (await client.run("chats")).data as { chats: ChatSummary[]; agents: { name: string }[] };
    expect(list.chats.map((chat) => chat.id)).toEqual([turn.chat.id]);
    expect(list.agents.map((agent) => agent.name)).toEqual(["fake"]);
    expect((await client.run("chat_show")).text).toBe(`Chat ${turn.chat.id} with Fake agent (idle): hello there\nYou [1]: hello there\nFake agent: You said: hello there`);

    // The next message goes to the same chat; --agent starts another.
    expect((await send("again")).chat.id).toBe(turn.chat.id);
    expect((await send("new one", { agent: "fake" })).chat.id).not.toBe(turn.chat.id);
  });

  test("a message about the open canvas board tells the agent the board and the selected nodes", async () => {
    mkdirSync(path.join(project, ".ohmygame/canvas/boards"), { recursive: true });
    writeFileSync(path.join(project, ".ohmygame/canvas/index.json"), JSON.stringify({ version: 1, boards: [{ id: "b1", name: "Levels" }], documents: [] }));
    writeFileSync(path.join(project, ".ohmygame/canvas/boards/b1.json"), JSON.stringify({ version: 2, viewport: { width: 1280, height: 720 }, nodes: [{ id: "hero", type: "image", title: "Hero", position: { x: 0, y: 0 }, data: {} }, { id: "note", type: "text", position: { x: 0, y: 0 }, data: {} }], edges: [] }));
    const turn = await send("make it bigger", { board: "b1", nodes: ["hero", "gone"] });
    expect(turn.items[0]).toMatchObject({ kind: "user", text: "make it bigger", canvas: { name: "Levels", selected: 1 } });
    expect(texts(turn.items)[1]).toBe('agent:You said: make it bigger\n\n(The person has canvas board "Levels" (b1) open, with this node selected: hero "Hero" (image). The selection shows what the message is about; it doesn\'t limit the work. canvas_read (`omg canvas read --board b1`) reads it.)');
    // A board removed meanwhile: the message goes without it.
    const gone = await send("and now?", { board: "nope" });
    expect(gone.items[0]).not.toHaveProperty("canvas");
    expect(texts(gone.items)[1]).toBe("agent:You said: and now?");

    // The main design document (`design` in ohmygame.json): told when new to the agent and when it changes, not every turn.
    mkdirSync(path.join(project, "docs"), { recursive: true });
    writeFileSync(path.join(project, "docs/gdd.md"), "# Meteor Run\n\nDodge the rocks.");
    writeFileSync(path.join(project, "docs/notes.md"), "Faster rocks.");
    writeFileSync(path.join(project, "ohmygame.json"), JSON.stringify({ design: "docs/gdd.md" }));
    const told = '\n\n(The game\'s main design document is "docs/gdd.md" (read it directly). Follow it where the work touches the game\'s design.)';
    expect(texts((await send("one")).items)[1]).toBe(`agent:You said: one${told}`);
    expect(texts((await send("two")).items)[1]).toBe("agent:You said: two");
    writeFileSync(path.join(project, "docs/gdd.md"), "# Meteor Run\n\nDodge the rocks. Grab the stars.");
    expect(texts((await send("three")).items)[1]).toContain('"docs/gdd.md" (changed since you were last told; ');
    // A document sent with the message: a copy as it was, and the chat names it.
    const sent = await send("tighten these", { document: "docs/notes.md" });
    expect(sent.items[0]).toMatchObject({ document: "notes" });
    expect(texts(sent.items)[1]).toContain('(The person sent the document "docs/notes.md" with this message; here it is as it was when sent.');
    expect(texts(sent.items)[1]).toMatch(/\n\nFaster rocks\.\)$/);
    await expect(send("and this", { document: "docs/nope.md" })).rejects.toThrow("There is no document docs/nope.md.");
    // Saving the selected pictures' style as a Skill.
    const style = await send("keep this look", { board: "b1", nodes: ["hero"], skill: true, style: true });
    expect(style.items[0]).toMatchObject({ skill: true, style: true });
    expect(texts(style.items)[1]).toBe("agent:Saved the style as level-tips.");
    await expect(send("no pictures", { skill: true, style: true })).rejects.toThrow("--style goes with --skill");
  });

  test("elements picked in the game go with a message: the agent is told where they are, the chat names them", async () => {
    const start = { tag: "button", text: "  Start ", selector: "#menu > button.start", box: { x: 10.4, y: 20, width: 120, height: 32.6 }, page: "/" };
    const turn = await send("make this bigger", { elements: [start, { tag: "canvas", selector: "canvas", box: { x: 0, y: 0, width: 800, height: 600 }, page: "/level.html" }] });
    expect(turn.items[0]).toMatchObject({ kind: "user", text: "make this bigger", elements: ['<button> "Start"', "<canvas>"] });
    expect(texts(turn.items)[1]).toBe(
      'agent:You said: make this bigger\n\n(The person picked these elements in the game preview:\n- <button> "Start" on page /; CSS path: #menu > button.start; box in page pixels: x 10, y 20, 120×33\n- <canvas> on page /level.html; CSS path: canvas; box in page pixels: x 0, y 0, 800×600\nFind them in the project\'s source from the text, classes and structure; elements a script creates have no markup of their own.)',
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
    // Quoted or in code, it's what was said, not asked for.
    expect(texts((await send("> try @level-tips\nwhat does `@preview` do?")).items)[1]).not.toContain("(The person names");
  });

  test("tool calls show as items, and a question waits for whoever answers first", async () => {
    const { data } = await client.run("chat_start", {});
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
    expect((await client.run("chat_stop")).data).toMatchObject({ stopped: true });
    const stopped = await finished(slow);
    expect(stopped.status).toBe("succeeded");
    expect(stopped.text).toMatch(/^Fake agent: 1\n.*\n {2}— Stopped\.$/s);

    const cancelled = await sendLater("slow again");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await client.cancel(cancelled.id);
    expect((await finished(cancelled)).status).toBe("cancelled");
    await idle();

    const asking = await sendLater("ask me");
    await eventsUntil(itemOf("confirm"));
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

    // Send now: the slow turn stops, the third goes, then the first.
    expect((await client.run("chat_send_now", { id: "q3" })).text).toBe("Stopping the turn; q3 goes next.");
    expect((await finished(slow)).text).toMatch(/— Stopped\.$/);
    expect((await finished(third)).text).toBe("Fake agent: You said: third in line");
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
    await client.run("chat_stop");
    await finished(thirdSlow);
  });

  test("a project can't be renamed while its agent works; after, its chats go with it", async () => {
    const asking = await sendLater("ask me");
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
    expect(texts(((await moved.run("chat_send", { text: "still here?" })).data as Turn).items).at(-1)).toBe("agent:You said: still here?");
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
    expect(texts((await send("back?")).items)).toEqual(["user:back?", "agent:You said: back?"]);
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
    expect(((await client.run("project_files", {})).data as { files: { path: string }[] }).files.map((file) => file.path)).toContain("debug.log");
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

    // Unreadable checkpoints from a newer version prevent pruning any objects.
    writeFileSync(path.join(project, ".ohmygame", "checkpoints", "future01.json"), JSON.stringify({ version: 99, createdAt: new Date().toISOString() }));
    writeFileSync(path.join(project, "kept-for-future.bin"), "keep-me");
    await send("hello", { chat: chat2 });
    expect(objectCount()).toBeGreaterThan(afterEdit);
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
    expect(reply).toContain('The game\'s main design document is "docs/design.md"');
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
    const pictured = (await client.run("chat_send", { text: "a picture", images: [`data:image/png;base64,${Buffer.from("png").toString("base64")}`] })).data as { items: ChatItem[] };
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
    // and keep newly created assets and .ohmygame/media/ outputs.
    const detail = [oldAsset, freshMedia, freshAsset, emptyAsset, playShot, browserShot, chatUpload, tmpScratch].join("\n");
    expect(producedMediaFiles(project, { action: "command", target: "omg gen image hero" }, detail, now - 5_000, now)).toEqual([
      ".ohmygame/media/gen/hero.png",
      "assets/boss.png",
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
            steered.push(message.text);
            accepted?.();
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

    // 2. Failed limits poll preserves live turn-reported limits instead of wiping them.
    const limits = (await client.run("chat_limits", { agent: "alpha" })).data as { agents: { limits: { id: string; usedPercent: number }[] }[] };
    expect(limits.agents[0]?.limits).toEqual([expect.objectContaining({ id: "alpha/five_hour", usedPercent: 42 })]);

    // 3. Branched chat whose native source session is missing recovers by clearing `fork` and injecting conversation handoff.
    const branched = ((await client.run("chat_branch", {})).data as { chat: ChatSummary }).chat;
    await expect(send("after branch", { chat: branched.id })).rejects.toThrow("No conversation found");
    const recovered = await send("retry after branch", { chat: branched.id });
    expect(forksSeen.at(-1)).toBeNull();
    expect(sent.at(-1)).toContain("retry after branch");
    expect(sent.at(-1)).toContain("earlier agent session could not be resumed");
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
        { id: "1", files: [raw, "assets/deleted.png", uniqueMedia] },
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

  test("chat_send checks effort and speed from cached models without spawning driver.models()", async () => {
    let modelsCalls = 0;
    const sent: { effort?: string; speed?: string }[] = [];
    const driver: AgentDriver = {
      title: "CachedModelsAgent",
      async models() {
        modelsCalls++;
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

    // Warm cache: chat_models populates the cache; invalid effort/speed is refused without re-listing.
    await client.run("chat_models", { agent: "cached" });
    expect(modelsCalls).toBe(1);
    await expect(client.run("chat_send", { chat: first.chat.id, text: "bad effort", effort: "turbo" })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("not turbo") },
    });
    await expect(client.run("chat_send", { chat: first.chat.id, text: "bad speed", speed: "warp" })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("not warp") },
    });
    expect(modelsCalls).toBe(1);

    // Stale cache (>10 min TTL): chat_send still validates against stale cached models without spawning driver.models().
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    try {
      await client.run("chat_send", { chat: first.chat.id, text: "still fast", effort: "low", speed: "priority" });
      await expect(client.run("chat_send", { chat: first.chat.id, text: "still checked", effort: "turbo" })).rejects.toMatchObject({
        body: { code: "invalid_input", message: expect.stringContaining("not turbo") },
      });
      expect(modelsCalls).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
