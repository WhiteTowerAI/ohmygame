// The Claude Code driver (M6 task 3) against test/fixtures/fake-claude.ts, which speaks the stream-json Claude
// Code 2.1.336 spoke in experiments/H9; and paid calls an agent makes from a chat waiting for the person there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { chatModule, claudeDriver, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import type { ChatItem, ChatSummary, JobState } from "../packages/protocol/src/index.ts";

const root = path.resolve(import.meta.dirname, "..");
const fake = path.join(root, "test/fixtures/fake-claude.ts");
let temp: string;
let project: string;
let argsFile: string;
let engine: RunningEngine;
let client: EngineClient;

beforeAll(() => {
  execFileSync("cargo", ["build", "-q", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
  // The fake runs omg as Claude's Bash tool would; it finds the engine through the OMG_HOME the chat gives it.
  process.env.OMG_BIN = path.join(root, "crates/omg/target/debug/omg");
}, 180_000);
afterAll(() => {
  delete process.env.OMG_BIN;
  delete process.env.FAKE_CLAUDE_ARGS;
});

async function start(command = [process.execPath, fake]) {
  engine = await startEngine({ home: path.join(temp, "home"), testEntries: true, modules: [chatModule({ drivers: { claude: claudeDriver({ command }) } })] });
  client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
}

beforeEach(async () => {
  temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-chat-claude-")));
  project = path.join(temp, "game");
  mkdirSync(project);
  writeFileSync(path.join(project, "ohmygame.json"), "{}\n");
  argsFile = path.join(temp, "args.json");
  process.env.FAKE_CLAUDE_ARGS = argsFile;
  await start();
});

afterEach(async () => {
  await engine.close();
  rmSync(temp, { recursive: true, force: true });
});

type Turn = { chat: ChatSummary; items: ChatItem[] };
const send = async (text: string) => (await client.run("chat_send", { text })).data as Turn;
const texts = (items: ChatItem[]) => items.map((item) => `${item.kind}:${"text" in item ? item.text : "title" in item ? item.title : ""}`);

/** Sends without waiting; resolves with the question the turn stops on, and a way to finish the turn. */
async function sendAndAsk(text: string): Promise<{ question: ChatItem & { kind: "confirm" }; job: JobState; finish(): Promise<string> }> {
  const response = await client.call("chat_send", { text }, { wait: 0 });
  if (!("job" in response)) throw new Error(`Expected a job, got ${JSON.stringify(response)}`);
  const job = response.job;
  for (let tries = 0; tries < 500; tries++) {
    const { items } = (await client.run("chat_show")).data as { items: ChatItem[] };
    const question = items.findLast((item) => item.kind === "confirm" && !item.answer);
    if (question?.kind === "confirm")
      return {
        question,
        job,
        finish: async () => {
          const done = await client.job(job.id, 10_000);
          if ("result" in done) return done.result.text;
          if ("error" in done) return `error: ${done.error.message}`;
          throw new Error("The turn didn't end");
        },
      };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("No question came");
}

describe("Claude Code", () => {
  test("replies stream in; it runs in acceptEdits with omg allowed, and resumes its session in a new process", async () => {
    const first = await send("hello");
    expect(texts(first.items)).toEqual(["user:hello", "agent:You said: hello"]);
    const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
    expect(args.slice(0, 5)).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json"]);
    expect(args).toEqual(expect.arrayContaining(["--permission-prompt-tool", "stdio", "--permission-mode", "acceptEdits", "Bash(omg:*)", "--append-system-prompt"]));
    expect(args).not.toContain("--resume");
    const record = readFileSync(path.join(project, ".ohmygame/chats", `${first.chat.id}.jsonl`), "utf8");
    const session = /"session":"([^"]+)"/.exec(record)?.[1];
    expect(session).toBeTruthy();

    expect(texts((await send("edit the notes")).items)).toEqual(["user:edit the notes", "tool:Wrote notes.txt", "agent:Wrote it."]);
    expect(existsSync(path.join(project, "notes.txt"))).toBe(true);

    // A new engine starts a new process, which picks the conversation up where it was.
    await engine.close();
    await start();
    await send("are you back?");
    expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual(expect.arrayContaining(["--resume", session]));
  });

  test("its permission requests become questions in the chat", async () => {
    const asked = await sendAndAsk("run the cleanup");
    expect(asked.question).toMatchObject({ title: "Run rm -rf build", detail: "Remove the build folder", always: true });
    await client.run("chat_answer", { question: asked.question.id, answer: "always" });
    expect(await asked.finish()).toBe("  ? [2] Run rm -rf build (Remove the build folder): always\n  · Ran rm -rf build\nClaude Code: Allowed always.");

    const refused = await sendAndAsk("run it again");
    await client.run("chat_answer", { question: refused.question.id, answer: "no" });
    expect(await refused.finish()).toMatch(/Claude Code: Denied: The person said no\.$/);
  });

  test("stopping interrupts the turn; a crash is told in the chat and the next message starts it again", async () => {
    const response = await client.call("chat_send", { text: "slow please" }, { wait: 300 });
    expect("job" in response).toBe(true);
    await client.run("chat_stop");
    const job = (response as { job: JobState }).job;
    const done = await client.job(job.id, 10_000);
    expect("result" in done && done.result.text).toMatch(/^Claude Code: 1\n.*\n {2}— Stopped\.$/s);

    const crashed = await client.run("chat_send", { text: "die now" }).catch((cause: EngineCallError) => cause.body);
    expect(crashed).toMatchObject({ code: "failed", message: "Claude Code quit (3): boom: the fake ran out of luck" });
    expect(texts((await send("hello again")).items)).toEqual(["user:hello again", "agent:You said: hello again"]);
    expect(JSON.parse(readFileSync(argsFile, "utf8"))).toContain("--resume");
  });

  test("without Claude Code the chat says how to fix it", async () => {
    await engine.close();
    await start([path.join(temp, "no-claude")]);
    const failed = await client.run("chat_send", { text: "hi" }).catch((cause: EngineCallError) => cause.body);
    expect(failed).toMatchObject({ code: "failed", message: expect.stringMatching(/^Could not run Claude Code \(.*no-claude\): .*set OMG_CLAUDE/) });
  });
});

describe("calls an agent makes from a chat", () => {
  test("spending waits for the person in the chat, whatever the agent passes", async () => {
    const yes = await sendAndAsk("spend some money");
    expect(yes.question).toMatchObject({ title: "Spend credits: omg test slow", always: false });
    await client.run("chat_answer", { question: yes.question.id, answer: "yes" });
    expect(await yes.finish()).toMatch(/Claude Code: omg said: Done after 10 ms$/);

    const no = await sendAndAsk("spend some more");
    await client.run("chat_answer", { question: no.question.id, answer: "no" });
    const said = await no.finish();
    expect(said).toContain("· Ran omg test slow 10 (failed)");
    expect(said).toContain("The person said no in the chat.");
  });

  test("an agent can't answer a chat's questions, and outside a chat nothing changes", async () => {
    const asked = await sendAndAsk("run the cleanup");
    const { id } = ((await client.run("chats")).data as { chats: ChatSummary[] }).chats[0]!;
    const response = await fetch(`${engine.url}/v1/call/chat_answer`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-cwd": encodeURIComponent(project), "x-omg-chat": id },
      body: JSON.stringify({ question: asked.question.id, answer: "yes" }),
    });
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    await client.run("chat_stop");
    await asked.finish();

    // Without the header, --yes still works as before.
    expect((await client.run("test_publish", { title: "x" }, { yes: true })).text).toBe("Published “x”.");
  });
});
