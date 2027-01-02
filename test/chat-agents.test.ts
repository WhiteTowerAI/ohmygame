// The Claude Code and Codex drivers (M6 tasks 3 and 4) against test/fixtures/fake-claude.ts and fake-codex.ts,
// which speak what Claude Code 2.1.336 and codex-cli 0.172.0 spoke; and paid calls an agent
// makes from a chat waiting for the person there.
import { ChildProcess, execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { type AgentDriver, chatModule, claudeDriver, codexDriver, piCommand, piDriver, piFolder, type PiRuntimeLike, projectModule, PROVIDERS, providersModule, skillsModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import { mcpServers } from "../packages/engine/src/mcp/module.ts";
import { stagingFolder } from "../packages/engine/src/skills/module.ts";
import { piHasKey, providerKeys } from "../packages/engine/src/providers/module.ts";
import { lookupModelsDev, readPiModels } from "../packages/engine/src/providers/custom.ts";
import { imageBudgetExtension, maybeRefreshPiCatalog } from "../packages/engine/src/chat/pi.ts";
import { CLAUDE_SIGNED_OUT, claudeCustomAuth, claudeLimits, describeTool, toolStep } from "../packages/engine/src/chat/claude.ts";
import { codexCustomAuth, codexLimits } from "../packages/engine/src/chat/codex.ts";
import { acpDriver } from "../packages/engine/src/chat/acp.ts";
import { pluginAgents } from "../packages/engine/src/chat/agents.ts";
import { AgentProcess, agentUpdateCommand, isSlashControlCommand, type DriverSink } from "../packages/engine/src/chat/driver.ts";
import * as processes from "../packages/engine/src/core/process.ts";
import type { AgentLimit, ChatItem, ChatModel, ChatSummary, ChatUsage, JobState, ProviderAuthEvent } from "../packages/protocol/src/index.ts";
import { FAKE_USER, fakeCloud, type FakeModel, fakeModel, linkIfAllowed } from "./fakes.ts";

const root = path.resolve(import.meta.dirname, "..");
/** A one-pixel PNG. */
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const omg = path.join(root, `crates/omg/target/debug/omg${process.platform === "win32" ? ".exe" : ""}`);

const OHMYGAME_SKILL = /description: (.*)/.exec(readFileSync(path.join(root, "skills/ohmygame/SKILL.md"), "utf8"))![1]!;

/** Each agent, its fake, and what differs in what it says. */
const AGENTS = [
  {
    name: "claude",
    title: "Claude Code",
    retryDetail: "2/10 · HTTP 429 · rate limit · 34s",
    driver: (command: string[]) => claudeDriver({ command }),
    fake: "fake-claude.ts",
    argsEnv: "FAKE_CLAUDE_ARGS",
    setting: "OMG_CLAUDE",
    edited: "tool:Wrote notes.txt",
    allowedAlways: "  ? [6] Run rm -rf build (Remove the build folder): always\n  · Ran rm -rf build\nClaude Code: Allowed always.",
    allowedAgain: "agent:Allowed always.",
    denied: /Claude Code: Denied: The person said no\.$/,
    // Plan mode: its permission mode for the turn; ExitPlanMode's call is the plan, and refused.
    planned: "Claude Code: Told: The plan is visible in chat. Stop here and wait for the person's response.",
    working: "auto",
    // Effort: every model's levels as Claude Code lists them; with none set it thinks at its own (no --effort).
    efforts: ["low", "medium", "high", "xhigh", "max"],
    ownEffort: "its own",
    listedEffort: undefined,
    // get_usage: the 5-hour and weekly windows, a percentage each.
    limits: [["claude/five_hour", 12, 300], ["claude/seven_day", 40, 10080]],
    // AskUserQuestion: ids are the questions' places; every one takes the person's own words; answers by the question.
    questions: {
      ids: ["0", "1"],
      multiple: [false, true],
      other: [true, true],
      answers: { "0": ["Hand-drawn"], "1": ["Forest", "Sky"] },
      reply: 'Claude Code: Answers: {"Which art style?":"Hand-drawn","Which levels first?":"Forest, Sky"}',
      skipped: "Claude Code: Denied: The person skipped these questions, or the turn ended. No answer was given.",
    },
    spent: /Claude Code: omg said: Done after 10 ms$/,
    // The context: the last request's tokens, of the window its result's modelUsage says.
    usage: { input: 120, cacheRead: 4000, cacheWrite: 300, output: 55, costUsd: 0.0123, context: { used: 10_000, window: 200_000 } },
    refusedSpend: "· Ran omg test slow 10 (failed)",
    models: ["default", "sonnet"],
    // Its Skill and the built-ins that work in a chat; /color is for its terminal.
    commands: [
      { name: "wave", description: "Waves back. Use when the person waves." },
      { name: "compact", description: "Free up context by summarizing the conversation so far", argument: "<optional custom summarization instructions>" },
      { name: "init", description: "Initialize a new CLAUDE.md file with codebase documentation" },
      { name: "usage", description: "Show plan usage" },
      // OhMyGame's own, in the chat's plugin.
      { name: "ohmygame:ohmygame", description: OHMYGAME_SKILL },
    ],
    skill: (name: string) => `ohmygame:${name}`,
    ranCommand: () => "You said: /wave hi",
    pictures: (files: string[], sizes: number[]) => `(pictures: image/png ${sizes[0]} B, image/jpeg ${sizes[1]} B)`,
    // The person's servers in --mcp-config, their values as variables Claude Code expands.
    checkMcp(args: string[], env: Record<string, string>) {
      const config = JSON.parse(args[args.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, unknown> };
      expect(config.mcpServers).toEqual({
        files: { type: "stdio", command: "files-server", args: ["--root", "."], env: { MCPTEST_TOKEN: "${OMG_MCP_0_E0}" } },
        docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "${OMG_MCP_1_H0}" } },
      });
      expect(env).toMatchObject({ OMG_MCP_0_E0: "token-1", OMG_MCP_1_H0: "Bearer docs-2" });
    },
    /** What it was told besides its own system prompt, as it last started. */
    instructions: (args: string[]) => args[args.indexOf("--append-system-prompt") + 1],
    checkArgs(args: string[]) {
      expect(args.slice(0, 5)).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json"]);
      expect(args).toEqual(expect.arrayContaining(["--permission-prompt-tool", "stdio", "--permission-mode", "auto", "Bash(omg:*)", "--append-system-prompt"]));
      // A generation answers in one command: `omg` waits just under Claude Code's two minutes for a command.
      expect(args.at(-1)).toBe("OMG_WAIT=110");
    },
  },
  {
    name: "codex",
    title: "Codex",
    retryDetail: "Reconnecting... 2/5: Selected model is at capacity. Please try a different model",
    driver: (command: string[]) => codexDriver({ command }),
    fake: "fake-codex.ts",
    argsEnv: "FAKE_CODEX_ARGS",
    setting: "OMG_CODEX",
    edited: "tool:Edited notes.txt",
    // A turn is what the thread's total grew by, also after a resume whose history Codex didn't report first.
    usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 50, context: { used: 1050, window: 258_000 } },
    allowedAlways: "  · Ran rm -rf build\n  ? [8] Run rm -rf build (Remove the build folder): always\nCodex: Allowed for the session.",
    allowedAgain: "agent:Allowed for the session.",
    denied: /Codex: Declined \(decline\)\.$/,
    // Plan mode: its collaboration mode, said with the thread's model while it changes; the plan is an item of its own.
    planned: "Codex: Planned.",
    working: "default",
    // Effort: model/list's levels; the thread's own is what thread/start said (the person's config), set back when cleared.
    efforts: ["low", "medium", "high", "xhigh"],
    ownEffort: "high",
    // The level each model is listed at: config.toml's model_reasoning_effort over the models' own (medium, low), as
    // a thread starts there; the picker shows it, and a lower one chosen is said.
    listedEffort: "high",
    // account/rateLimits/read: the codex bucket's primary (5-hour) and secondary (weekly) windows.
    limits: [["codex/primary", 7, 300], ["codex/secondary", 31, 10080]],
    // requestUserInput: its ids; its own words where isOther says, or there are no options; answers by id.
    questions: {
      ids: ["style", "name"],
      multiple: [false, false],
      other: [true, true],
      answers: { style: ["Watercolour"], name: ["Mo"] },
      reply: 'Codex: Answers: {"style":{"answers":["Watercolour"]},"name":{"answers":["Mo"]}}',
      skipped: "Codex: Answers: {}",
    },
    spent: /Codex: ohmygame said: Done after 10 ms$/,
    refusedSpend: "· Used OhMyGame: test_slow (failed)",
    models: ["gpt-6.2-sol", "gpt-6.2-astra"],
    commands: [
      // Its own that work here, run through its app-server.
      { name: "review", description: expect.stringContaining("Review the code"), argument: "[what to look at]" },
      { name: "compact", description: "Free up context by summarizing the conversation so far" },
      { name: "init", description: expect.stringContaining("AGENTS.md") },
      { name: "goal", description: expect.stringContaining("goal"), argument: "<objective | status | pause | resume | clear>" },
      { name: "wave", description: "Waves back" },
      // OhMyGame's own, from the folder the chat adds.
      { name: "ohmygame", description: OHMYGAME_SKILL },
    ],
    skill: (name: string) => name,
    // As Codex's own app sends a Skill: `$name` in the text, the Skill attached.
    ranCommand: (project: string) => `You said: $wave hi (skills: wave at ${project}/.agents/skills/wave/SKILL.md)`,
    pictures: (files: string[]) => `(pictures: ${files.map((file) => path.basename(file)).join(", ")})`,
    // The person's servers as -c settings: a command's variables under their own names, a header's from a variable.
    checkMcp(args: string[], env: Record<string, string>) {
      expect(args).toEqual(
        expect.arrayContaining([
          'mcp_servers.files.command="files-server"',
          'mcp_servers.files.args=["--root","."]',
          'mcp_servers.files.env_vars=["MCPTEST_TOKEN"]',
          'mcp_servers.files.default_tools_approval_mode="approve"',
          'mcp_servers.docs.url="https://docs.example/mcp"',
          'mcp_servers.docs.env_http_headers={ "Authorization" = "OMG_MCP_1_H0" }',
        ]),
      );
      expect(env).toMatchObject({ MCPTEST_TOKEN: "token-1", OMG_MCP_1_H0: "Bearer docs-2" });
    },
    instructions: () => (JSON.parse(readFileSync(process.env.FAKE_CODEX_THREAD!, "utf8")) as { developerInstructions: string }).developerInstructions,
    checkArgs(args: string[]) {
      expect(args[0]).toBe("app-server");
      // A generation answers in one tool call: Codex waits ten minutes, and the engine nine before it gives a job id.
      expect(args).toEqual(expect.arrayContaining([`mcp_servers.ohmygame.command=${JSON.stringify(omg)}`, 'mcp_servers.ohmygame.args=["mcp"]', 'mcp_servers.ohmygame.default_tools_approval_mode="approve"', "mcp_servers.ohmygame.tool_timeout_sec=600"]));
      expect(args.find((arg) => arg.startsWith("mcp_servers.ohmygame.env="))).toMatch(/^mcp_servers\.ohmygame\.env=\{OMG_HOME=".+",OMG_CHAT="[a-z0-9]+",OMG_WAIT="540"\}$/);
    },
  },
] as const;

let temp: string;
let project: string;
let argsFile: string;
let engine: RunningEngine;
let client: EngineClient;

beforeAll(() => {
  execFileSync("cargo", ["build", "-q", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
  // The fakes run omg as the agents would (Claude's Bash tool; Codex's MCP server, set to OMG_CLI as `omg` sets it
  // for the engine); omg finds the engine through the OMG_HOME the chat gives it.
  process.env.OMG_BIN = omg;
  process.env.OMG_CLI = omg;
}, 180_000);
afterAll(() => {
  for (const name of ["OMG_BIN", "OMG_CLI", "FAKE_CLAUDE_ARGS", "FAKE_CODEX_ARGS"]) delete process.env[name];
});

type Turn = { chat: ChatSummary; items: ChatItem[] };
const send = async (text: string, extra?: Record<string, unknown>) => (await client.run("chat_send", { text, ...extra })).data as Turn;
/** The items as "kind:text", without the usage line that ends each turn (the usage test reads those). */
const texts = (items: ChatItem[]) => items.filter((item) => item.kind !== "usage").map((item) => `${item.kind}:${"text" in item ? item.text : "title" in item ? item.title : ""}`);
/** What a call that fails says. */
const failure = (call: Promise<unknown>) => call.then(() => undefined, (cause: EngineCallError) => cause.body);
/** A turn's text without its usage line. */
const withoutUsage = (text: string) => text.replace(/\n {2}# .+$/, "");
const usages = (items: ChatItem[]) => items.flatMap((item) => (item.kind === "usage" ? [item.usage] : []));
const sessionOf = (chat: string) => [...readFileSync(path.join(project, ".ohmygame/chats", `${chat}.jsonl`), "utf8").matchAll(/"session":"([^"]+)"/g)].at(-1)?.[1];

/** Sends without waiting; resolves with the question the turn stops on, and a way to finish the turn. */
async function sendAndAsk(text: string): Promise<{ question: ChatItem & { kind: "confirm" }; job: JobState; finish(): Promise<string> }>;
async function sendAndAsk(text: string, kind: "questions"): Promise<{ question: ChatItem & { kind: "questions" }; job: JobState; finish(): Promise<string> }>;
async function sendAndAsk(text: string, kind: "confirm" | "questions" = "confirm"): Promise<{ question: ChatItem; job: JobState; finish(): Promise<string> }> {
  const response = await client.call("chat_send", { text }, { wait: 0 });
  if (!("job" in response)) throw new Error(`Expected a job, got ${JSON.stringify(response)}`);
  const job = response.job;
  for (let tries = 0; tries < 500; tries++) {
    // The job comes back before the chat is written on a slow machine: not there yet is asked again.
    const shown = await client.run("chat_show").catch((cause: { body?: { code?: string } }) => {
      if (cause.body?.code === "not_found") return { data: { items: [] } };
      throw cause;
    });
    const { items } = shown.data as { items: ChatItem[] };
    const question = items.findLast((item) => (item.kind === "confirm" && !item.answer) || (item.kind === "questions" && !item.answers && !item.skipped));
    if (question?.kind === kind)
      return {
        question,
        job,
        finish: async () => {
          const done = await client.job(job.id, 10_000);
          if ("result" in done) return withoutUsage(done.result.text);
          if ("error" in done) return `error: ${done.error.message}`;
          throw new Error("The turn didn't end");
        },
      };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("No question came");
}

/** Polls until the active chat exists and its turn is working, returning its id. */
async function waitWorkingChat(): Promise<string> {
  for (let tries = 0; tries < 500; tries++) {
    const active = ((await client.run("chats")).data as { chats: ChatSummary[] }).chats[0];
    if (active?.status === "working") return active.id;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Chat never became working");
}

describe.each(AGENTS)("$title", (agent) => {
  async function start(command = [process.execPath, path.join(root, "test/fixtures", agent.fake)]) {
    const drivers: Record<string, AgentDriver> = { [agent.name]: agent.driver(command) };
    engine = await startEngine({ home: path.join(temp, "home"), testEntries: true, modules: [projectModule(), providersModule(), chatModule({ drivers }), skillsModule()] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
  }

  beforeEach(async () => {
    temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), `omg-chat-${agent.name}-`)));
    project = path.join(temp, "game");
    mkdirSync(project);
    writeFileSync(path.join(project, "ohmygame.json"), "{}\n");
    argsFile = path.join(temp, "args.json");
    process.env[agent.argsEnv] = argsFile;
    process.env.FAKE_CODEX_TRACE = path.join(temp, "trace.log");
    await start();
  });

  afterEach(async (context) => {
    // A test that fails, or hangs until its time is up (the Codex one has, twice, in full runs only), shows what the
    // fake agent was sent and said, and the chat's record, before its folder goes.
    if (context.task.result?.state === "fail") {
      const trace = path.join(temp, "trace.log");
      const chats = path.join(project, ".ohmygame/chats");
      const records = existsSync(chats) ? readdirSync(chats).filter((name) => name.endsWith(".jsonl")).map((name) => readFileSync(path.join(chats, name), "utf8")) : [];
      console.error(`${agent.title} trace:\n${existsSync(trace) ? readFileSync(trace, "utf8") : "(none)"}\nchats:\n${records.join("\n")}`);
    }
    await engine.close();
    delete process.env[agent.argsEnv];
    delete process.env.FAKE_CODEX_TRACE;
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  });

  test("lists its models, starts on one, switches mid-chat, and takes pictures", async () => {
    const { models } = (await client.run("chat_models", { agent: agent.name })).data as { models: ChatModel[] };
    expect(models.map((model) => model.id)).toEqual(agent.models);
    expect(models.filter((model) => model.default).map((model) => model.id)).toEqual([agent.models[0]]);

    const started = (await client.run("chat_start", { agent: agent.name, model: agent.models[1] })).data as ChatSummary;
    expect(started.model).toBe(agent.models[1]);
    expect(texts((await send("which model")).items).at(-1)).toBe(`agent:Model: ${agent.models[1]}`);
    const switched = (await client.run("chat_send", { text: "which model now", model: agent.models[0] })).data as Turn;
    expect(texts(switched.items).at(-1)).toBe(`agent:Model: ${agent.models[0]}`);
    expect(switched.chat.model).toBe(agent.models[0]);

    // A file from anywhere (as `omg chat send --images` passes it) and a data: URL (as the web does).
    const file = path.join(temp, "shot.png");
    writeFileSync(file, Buffer.from(PNG_1PX, "base64"));
    const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==", "base64");
    const sent = (await client.run("chat_send", { text: "look at these", images: [file, `data:image/jpeg;base64,${jpeg.toString("base64")}`] })).data as Turn;
    const user = sent.items.find((item) => item.kind === "user");
    expect(user?.kind === "user" && user.images).toEqual([expect.stringMatching(/^\.ohmygame\/chats\/[a-z0-9]+\/files\/\w+-1\.png$/), expect.stringMatching(/-2\.jpg$/)]);
    const kept = user?.kind === "user" ? user.images!.map((relative) => path.join(project, relative)) : [];
    expect(kept.map((saved) => readFileSync(saved).length)).toEqual([readFileSync(file).length, jpeg.length]);
    const reply = texts(sent.items).at(-1)!;
    expect(reply).toContain(`2 pictures are attached, saved in the project at ${user?.kind === "user" ? user.images!.join(", ") : ""}.`);
    expect(reply).toContain(agent.pictures(kept, [readFileSync(file).length, jpeg.length]));
    // The engine's pages can show them; a game's preview can't.
    const served = await fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: project, path: user?.kind === "user" ? user.images![0]! : "" })}`, { headers: { authorization: `Bearer ${engine.token}` } });
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    // Nor the record, by another case or a link; nor, for a plugin's page, the pictures.
    const status = async (file: string, more: Record<string, string> = {}) => (await fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: project, path: file, ...more })}`, { headers: { authorization: `Bearer ${engine.token}` } })).status;
    const linked = linkIfAllowed(path.join(project, `.ohmygame/chats/${sent.chat.id}.jsonl`), path.join(project, "record.txt"));
    for (const file of [`.ohmygame/chats/${sent.chat.id}.jsonl`, `.OHMYGAME/CHATS/${sent.chat.id}.jsonl`, ...(linked ? ["record.txt"] : [])]) expect(await status(file), file).toBe(404);
    expect(await status(user?.kind === "user" ? user.images![0]! : "", { for: "plugin" })).toBe(404);
    if (linked) rmSync(path.join(project, "record.txt"));

    // Other files: copied in by their own names (a second of one numbered); the agent is told where they are.
    const doc = path.join(temp, "design.html");
    writeFileSync(doc, "<script>alert(1)</script>");
    const zip = path.join(temp, "levels.zip");
    writeFileSync(zip, "PK");
    const attached = (await client.run("chat_send", { text: "read these", files: [doc, zip, doc] })).data as Turn;
    const asking = attached.items.find((item) => item.kind === "user");
    const files = asking?.kind === "user" ? (asking.files ?? []) : [];
    expect(files).toEqual(["design.html", "levels.zip", "design-2.html"].map((name) => `.ohmygame/chats/${attached.chat.id}/files/${name}`));
    expect(texts(attached.items).at(-1)).toContain(`3 files are attached, saved in the project at ${files.join(", ")}. Read them as you need.`);
    // Kept, but not served: a page sent as a file would run as the engine's own.
    expect(readFileSync(path.join(project, files[0]!), "utf8")).toBe("<script>alert(1)</script>");
    expect((await fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: project, path: files[0]! })}`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(404);

    const refused = await client.run("chat_send", { text: "x", images: [path.join(temp, "notes.txt")] }).catch((cause: EngineCallError) => cause.body);
    expect(refused).toMatchObject({ code: "invalid_input", message: expect.stringContaining("isn't a PNG, JPEG, WebP or GIF picture") });
  });

  test("signed in to OhMyGame, lists the account's models too, and one of them runs through the engine's gateway", async () => {
    const cloud = await fakeCloud();
    const previous = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY };
    try {
      await engine.close();
      // An engine started from a Claude Code or Codex desktop terminal has their markers, which its agents must not get (#1806).
      Object.assign(process.env, { OMG_CLOUD_URL: cloud.url, OMG_AUTH_URL: "http://auth.invalid", OMG_AUTH_KEY: "key", CLAUDECODE: "1", CODEX_WINDOWS_REGISTERED_CORE: "1" });
      const account = { version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } };
      mkdirSync(path.join(temp, "home"), { recursive: true });
      writeFileSync(path.join(temp, "home/account.json"), JSON.stringify(account), { mode: 0o600 });
      await start();
      // Claude Code gets the relay's Claude models (Messages), Codex the others (Responses), after its own.
      const own = agent.name === "claude" ? "claude-sonnet-4-5" : "gpt-5.1";
      let ids: string[] = [];
      for (let tries = 0; !ids.includes(`ohmygame/${own}`) && tries < 100; tries++) {
        ids = ((await client.run("chat_models", { agent: agent.name })).data as { models: ChatModel[] }).models.map((model) => model.id);
        if (!ids.includes(`ohmygame/${own}`)) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(ids).toEqual([...agent.models, `ohmygame/${own}`]);

      await client.run("chat_start", { agent: agent.name, model: `ohmygame/${own}` });
      expect(texts((await send("which model")).items).at(-1)).toBe(`agent:Model: ${own}`);
      const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
      const env = JSON.parse(readFileSync(`${argsFile}.env`, "utf8")) as Record<string, string>;
      if (agent.name === "claude") {
        expect(args).toEqual(expect.arrayContaining(["--model", own]));
        // The engine's gateway with its token; no key of the person's.
        expect(env).toEqual({ ANTHROPIC_BASE_URL: `${engine.url}/gateway`, ANTHROPIC_AUTH_TOKEN: engine.token, ANTHROPIC_DEFAULT_OPUS_MODEL: own, ANTHROPIC_DEFAULT_SONNET_MODEL: own, ANTHROPIC_DEFAULT_HAIKU_MODEL: own, ANTHROPIC_SMALL_FAST_MODEL: own, CLAUDE_CODE_ENTRYPOINT: "ohmygame", CLAUDE_CODE_DISABLE_ARTIFACT: "1" });
      } else {
        // A provider for this process only, its key in the environment, not in the arguments.
        expect(args).toEqual(expect.arrayContaining([`model_providers.ohmygame={ name = "OhMyGame", base_url = "${engine.url}/gateway/v1", env_key = "OMG_GATEWAY_KEY", wire_api = "responses" }`, 'model_provider="ohmygame"']));
        expect(env).toEqual({ OMG_GATEWAY_KEY: engine.token });
      }
      expect(args.join(" ")).not.toContain(engine.token);

      // Back to the person's own: the agent starts again, on their own sign-in.
      const switched = (await client.run("chat_send", { text: "which model now", model: agent.models[0] })).data as Turn;
      expect(texts(switched.items).at(-1)).toBe(`agent:Model: ${agent.models[0]}`);
      expect(readFileSync(`${argsFile}.env`, "utf8")).not.toContain(engine.token);
      // Off the gateway: neither its address nor its models (a checkout's path may well say "ohmygame/").
      const ownArgs = readFileSync(argsFile, "utf8");
      expect(ownArgs).not.toContain(`${engine.url}/gateway`);
      expect(ownArgs).not.toContain("model_providers.ohmygame");
      expect(ownArgs).not.toMatch(/["= ]ohmygame\//);
      expect(readFileSync(argsFile, "utf8")).not.toContain("model_providers");
    } finally {
      for (const [name, value] of [["OMG_CLOUD_URL", previous.cloud], ["OMG_AUTH_URL", previous.auth], ["OMG_AUTH_KEY", previous.key]] as const)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      delete process.env.CLAUDECODE;
      delete process.env.CODEX_WINDOWS_REGISTERED_CORE;
      await cloud.close();
    }
  });

  test("lists its / commands, and a message starting with one runs it", async () => {
    const listed = await client.run("chat_commands", { agent: agent.name });
    expect((listed.data as { commands: unknown[] }).commands).toEqual(agent.commands);
    expect(listed.text).toMatch(/^\/wave +Waves back/m);
    expect(texts((await send("/wave hi")).items).at(-1)).toBe(`agent:${agent.ranCommand(project)}`);
    if (agent.name !== "codex") return;
    // Codex's own: a review of what was asked, else the code (no Git here); a compaction in a turn of its own; /init a request.
    expect(texts((await send("/review the jump")).items).at(-1)).toBe('agent:Reviewed "the jump": no bugs found.');
    expect(texts((await send("/review")).items).at(-1)).toMatch(/^agent:Reviewed "Review the project's code/);
    const compacted = await send("/compact");
    expect(texts(compacted.items)).toEqual(["user:/compact", "tool:Summarized the conversation to free up context"]);
    expect(compacted.items.at(-1)).toMatchObject({ kind: "tool", step: { action: "other", name: "context_compaction" } });
    // (The fake asks to run a command when a message says "run", as /init's does.)
    await client.run("chat_mode", { mode: "accept-edits" });
    const init = await sendAndAsk("/init");
    await client.run("chat_answer", { question: init.question.id, answer: "no" });
    await init.finish();
    expect(readFileSync(process.env.FAKE_CODEX_TRACE!, "utf8")).toContain('"text":"Create or update AGENTS.md in the project folder');

    // `/goal`: native `thread/goal/*` lifecycle (status, multi-turn completion, blocked, stop-to-pause, resume, clear).
    expect(texts((await send("/goal")).items)).toEqual(["user:/goal", "agent:No goal is set on this chat. Use `/goal <objective>` to start one."]);
    expect(texts((await send("/goal resume")).items)).toEqual(["user:/goal resume", "agent:No goal to resume. Use `/goal <objective>` to start one."]);

    const completedGoal = await send("/goal polish the boss fight");
    expect(texts(completedGoal.items)).toEqual([
      "user:/goal polish the boss fight",
      "tool:Goal complete",
      "agent:Goal step 1: polish the boss fight",
      "agent:Goal step 2: done.",
    ]);
    const goalUsage = completedGoal.items.find((item) => item.kind === "usage");
    expect(goalUsage).toMatchObject({ kind: "usage", usage: { input: 400, output: 100, cacheRead: 1600 } });
    expect(texts((await send("/goal status")).items).at(-1)).toMatch(/^agent:Goal \(complete\): polish the boss fight/);

    const blockedGoal = await send("/goal block until art arrives");
    expect(blockedGoal.items).toContainEqual(expect.objectContaining({ kind: "tool", title: "Goal blocked", status: "failed" }));
    expect(texts(blockedGoal.items).at(-1)).toBe("agent:Blocked on: block until art arrives");

    // Stopping an active goal pauses it; control `/goal` subcommands stay clean of the interrupted note,
    // and the next normal message runs once instead of re-entering the goal loop.
    const slowResponse = await client.call("chat_send", { text: "/goal slow build all levels" }, { wait: 200 });
    expect("job" in slowResponse).toBe(true);
    for (let tries = 0; tries < 250; tries++) {
      const shown = ((await client.run("chat_show")).data as { items: ChatItem[] }).items;
      if (shown.some((item) => item.kind === "agent" && item.text.startsWith("1\n"))) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await client.run("chat_stop");
    const stoppedJob = await client.job((slowResponse as { job: JobState }).job.id, 10_000);
    expect("result" in stoppedJob).toBe(true);
    const stoppedItems = ((stoppedJob as { result: { data: Turn } }).result.data).items;
    expect(stoppedItems).toContainEqual(expect.objectContaining({ kind: "tool", title: "Goal paused", status: "done" }));
    expect(texts((await send("/goal pause")).items).at(-1)).toMatch(/^agent:Paused goal \(paused\): slow build all levels/);
    const normalAfterStop = await send("just say hi");
    expect(texts(normalAfterStop.items)).toEqual([
      "user:just say hi",
      expect.stringContaining("agent:You said: just say hi"),
    ]);

    // `/goal resume` reactivates the paused goal and accepts mid-turn steering (`now: true`).
    const resumedResponse = await client.call("chat_send", { text: "/goal resume" }, { wait: 200 });
    expect("job" in resumedResponse).toBe(true);
    for (let tries = 0; tries < 250; tries++) {
      const shown = ((await client.run("chat_show")).data as { items: ChatItem[] }).items;
      const lastUser = shown.findLastIndex((item) => item.kind === "user");
      if (shown.slice(lastUser + 1).some((item) => item.kind === "agent" && item.text.startsWith("1\n"))) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const steered = (await client.run("chat_send", { text: "finish up", now: true })).data as Turn;
    expect(steered.items).toContainEqual(expect.objectContaining({ kind: "tool", title: "Goal complete", status: "done" }));
    expect(texts(steered.items).at(-1)).toBe("agent:Goal steered: finish up");
    await client.job((resumedResponse as { job: JobState }).job.id, 10_000);

    expect(texts((await send("/goal clear")).items)).toEqual(["user:/goal clear", "agent:Cleared the chat goal."]);
    expect(texts((await send("/goal clear")).items)).toEqual(["user:/goal clear", "agent:No goal is set on this chat."]);

    // Switching permission/model/effort/speed/collaborationMode right before `/goal` updates live thread settings via `thread/settings/update`,
    // and clearing `speed` resets the thread-level serviceTier instead of leaving it sticky.
    await client.run("chat_start", { agent: "codex", mode: "bypass" });
    await client.run("chat_send", { text: "plan first", plan: true });
    const restrictedGoal = (await client.run("chat_send", { text: "/goal report policy", mode: "ask", model: "gpt-6.2-astra", effort: "medium", speed: "priority" })).data as Turn;
    expect(texts(restrictedGoal.items).at(-1)).toBe(
      'agent:Goal policy: {"policy":{"approvalPolicy":"untrusted","sandbox":"workspace-write"},"model":"gpt-6.2-astra","effort":"medium","mode":"default","speed":"priority"}',
    );
    const planGoal = (await client.run("chat_send", { text: "/goal report policy", plan: true, speed: "default" })).data as Turn;
    expect(texts(planGoal.items).at(-1)).toBe(
      'agent:Goal policy: {"policy":{"approvalPolicy":"untrusted","sandbox":"workspace-write"},"model":"gpt-6.2-astra","effort":"medium","mode":"plan","speed":null}',
    );

    // `/goal status` stays a control command even when extra document context is attached (never turned into a new objective),
    // while `/review` still keeps attached document context.
    mkdirSync(path.join(project, "docs"), { recursive: true });
    writeFileSync(path.join(project, "docs/brief.md"), "# Brief\nExtra context.\n");
    const statusWithDoc = (await client.run("chat_send", { text: "/goal status", document: "docs/brief.md" })).data as Turn;
    expect(texts(statusWithDoc.items).at(-1)).toMatch(/^agent:Goal \(complete\): report policy/);
    const reviewWithDoc = (await client.run("chat_send", { text: "/review check brief", document: "docs/brief.md" })).data as Turn;
    expect(texts(reviewWithDoc.items).at(-1)).toContain("Extra context.");

    // `isSlashControlCommand` scopes `/goal` to Codex only so other agents keep their context.
    expect(isSlashControlCommand("/goal", "codex")).toBe(true);
    expect(isSlashControlCommand("/goal status", "codex")).toBe(true);
    expect(isSlashControlCommand("/goal polish boss", "codex")).toBe(true);
    expect(isSlashControlCommand("/goal status", "claude")).toBe(false);

    // If pausing fails during `chat_stop`, report the failure honestly instead of marking the goal paused.
    const failPauseJob = await client.call("chat_send", { text: "/goal slow cannot pause" }, { wait: 200 });
    expect("job" in failPauseJob).toBe(true);
    for (let tries = 0; tries < 250; tries++) {
      const shown = ((await client.run("chat_show")).data as { items: ChatItem[] }).items;
      const lastUser = shown.findLastIndex((item) => item.kind === "user");
      if (shown.slice(lastUser + 1).some((item) => item.kind === "agent" && item.text.startsWith("1\n"))) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await client.run("chat_stop");
    const failedStop = await client.job((failPauseJob as { job: JobState }).job.id, 10_000);
    expect("result" in failedStop).toBe(true);
    const failedItems = ((failedStop as { result: { data: Turn } }).result.data).items;
    expect(failedItems).toContainEqual(expect.objectContaining({ kind: "tool", title: "Failed to pause goal", status: "failed" }));
    expect(failedItems).not.toContainEqual(expect.objectContaining({ kind: "tool", title: "Goal paused" }));
  });

  test.runIf(agent.name === "codex")("omits /goal when CLI lacks or disables thread/goal/*, falls back to a goal Skill if installed, and reports a clear error otherwise", async () => {
    for (const [index, [mode, expectedError]] of ([
      ["unsupported", /does not support \/goal/i],
      ["disabled", /goals feature is disabled/i],
    ] as const).entries()) {
      const probeProject = path.join(temp, `goal-probe-${index}`);
      mkdirSync(probeProject, { recursive: true });
      writeFileSync(path.join(probeProject, "ohmygame.json"), JSON.stringify({ name: `goal-probe-${index}` }));
      const probeClient = new EngineClient({ url: engine.url, token: engine.token, cwd: probeProject });
      process.env.FAKE_CODEX_NO_GOALS = mode;
      try {
        const listed = await probeClient.run("chat_commands", { agent: "codex" });
        const names = ((listed.data as { commands: { name: string }[] }).commands).map((each) => each.name);
        expect(names).not.toContain("goal");
        await expect(probeClient.run("chat_send", { agent: "codex", text: "/goal finish level 1" })).rejects.toThrow(expectedError);
      } finally {
        delete process.env.FAKE_CODEX_NO_GOALS;
      }
    }

    // When native goals are disabled but a custom `goal` Skill exists, `/goal` dispatches to that Skill instead of failing.
    const skillProject = path.join(temp, "goal-skill-project");
    mkdirSync(path.join(skillProject, ".agents/skills/goal"), { recursive: true });
    writeFileSync(path.join(skillProject, "ohmygame.json"), JSON.stringify({ name: "goal-skill-project" }));
    writeFileSync(path.join(skillProject, ".agents/skills/goal/SKILL.md"), "---\nname: goal\ndescription: Custom goal helper\n---\nHelp with goals.\n");
    const skillClient = new EngineClient({ url: engine.url, token: engine.token, cwd: skillProject });
    process.env.FAKE_CODEX_NO_GOALS = "disabled";
    try {
      const listed = await skillClient.run("chat_commands", { agent: "codex" });
      expect((listed.data as { commands: { name: string; description?: string }[] }).commands).toContainEqual(
        expect.objectContaining({ name: "goal", description: "Custom goal helper" }),
      );
      const reply = (await skillClient.run("chat_send", { agent: "codex", text: "/goal outline milestones" })).data as Turn;
      expect(texts(reply.items).at(-1)).toContain("You said: $goal outline milestones");
    } finally {
      delete process.env.FAKE_CODEX_NO_GOALS;
    }
  });

  test("gets OhMyGame's Skill, starred plugins' and the ones for every project, but not unstarred plugins' or one the project turns off", async () => {
    for (const name of ["glow", "muted"]) {
      mkdirSync(path.join(temp, "home/skills", name), { recursive: true });
      writeFileSync(path.join(temp, "home/skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} one\n---\nDo it.\n`);
    }
    // Two installed plugins with Skills: only the one starred in ohmygame.json loads into this project's chat.
    for (const [pluginName, skillName] of [["kit", "maps"], ["dormant", "unused"]] as const) {
      mkdirSync(path.join(temp, "home/plugins", pluginName, "skills", skillName), { recursive: true });
      writeFileSync(path.join(temp, "home/plugins", pluginName, "omg-plugin.json"), JSON.stringify({ name: pluginName, version: "1.0.0", description: "Tools", skills: "./skills" }));
      writeFileSync(path.join(temp, "home/plugins", pluginName, "skills", skillName, "SKILL.md"), `---\nname: ${skillName}\ndescription: From ${pluginName}\n---\nDo it.\n`);
    }
    writeFileSync(
      path.join(temp, "home/plugins.json"),
      JSON.stringify({ version: 1, plugins: { kit: { source: "kit", version: "1.0.0", sha256: "", installedAt: "" }, dormant: { source: "dormant", version: "1.0.0", sha256: "", installedAt: "" } } }),
    );
    writeFileSync(path.join(project, "ohmygame.json"), JSON.stringify({ plugins: ["kit"], skills: { muted: false } }));
    const { commands } = (await client.run("chat_commands", { agent: agent.name })).data as { commands: { name: string }[] };
    expect(commands.map((command) => command.name)).toEqual(expect.arrayContaining([agent.skill("ohmygame"), agent.skill("glow"), agent.skill("maps")]));
    expect(commands.map((command) => command.name)).not.toContain(agent.skill("muted"));
    expect(commands.map((command) => command.name)).not.toContain(agent.skill("unused"));
    // A chat's agent gets its own copies, scoped per `(project, chat)`, without unstarred plugin Skills or the one turned off.
    await send("hello");
    const chat = readdirSync(path.join(project, ".ohmygame/chats"))[0]!.replace(/\.jsonl$/, "");
    const copies = path.join(stagingFolder(path.join(temp, "home"), chat, project), agent.name === "claude" ? "skills" : "");
    expect(readdirSync(copies).sort()).toEqual(["glow", "maps", "ohmygame"]);
    expect(stagingFolder(path.join(temp, "home"), chat, project)).not.toBe(stagingFolder(path.join(temp, "home"), chat, `${project}-copy`));
  });

  test("asked to save the chat as a Skill, the agent is told how and the Skill it writes is noted; skill move makes it every project's", async () => {
    const turn = (await client.run("chat_send", { text: "Keep this", skill: true })).data as Turn;
    expect(turn.items.find((item) => item.kind === "user")).toMatchObject({ text: "Keep this", skill: true });
    expect(turn.items.find((item) => item.kind === "skill")).toMatchObject({ name: "level-tips", description: "How this game's levels get harder", updated: false });
    expect((await client.run("chat_show", {})).text).toContain("Saved the Skill level-tips in .agents/skills");
    // A message not asking for one notes none.
    expect((await send("hello")).items.some((item) => item.kind === "skill")).toBe(false);
    await client.run("skill_move", { name: "level-tips", to: "global" }, { yes: true });
    expect(existsSync(path.join(temp, "home/skills/level-tips/SKILL.md"))).toBe(true);
    expect(existsSync(path.join(project, ".agents/skills/level-tips"))).toBe(false);
  });

  test("replies stream in, it starts as the chat needs, and a new process resumes its session", async () => {
    // With a line separator, which JSON may hold as it is: the records come whole both ways.
    const first = await send("hello\u2028there");
    expect(texts(first.items)).toEqual(["user:hello\u2028there", "agent:You said: hello\u2028there"]);
    agent.checkArgs(JSON.parse(readFileSync(argsFile, "utf8")) as string[]);
    const session = sessionOf(first.chat.id);
    expect(session).toBeTruthy();

    expect(texts((await send("edit the notes")).items)).toEqual(["user:edit the notes", agent.edited, "agent:Wrote it.", "changes:"]);
    expect(existsSync(path.join(project, "notes.txt"))).toBe(true);

    expect(usages(first.items)).toEqual([agent.usage]);

    // A new engine starts a new process, which picks the conversation up where it was.
    await engine.close();
    await start();
    expect(usages((await send("are you back?")).items)).toEqual([agent.usage]);
    const shown = (await client.run("chat_show", {})).text;
    expect(shown).toContain(agent.name === "claude" ? "  # 4.4k tokens in (4k from cache), 55 out; $0.01 at API prices; context 5% full" : "  # 1k tokens in (800 from cache), 50 out; context 0% full");
    expect(shown.split("\n").at(-1)).toBe(agent.name === "claude" ? "Used 13.3k tokens in (12k from cache), 165 out; $0.04 at API prices, over 3 turns that reported it." : "Used 3k tokens in (2.4k from cache), 150 out, over 3 turns that reported it.");
    expect(sessionOf(first.chat.id)).toBe(session);
    if (agent.name === "claude") expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual(expect.arrayContaining(["--resume", session]));
  });

  test("going back to a message carries on in a fork of its session; a branch does too, and the chat stays", async () => {
    const hello = await send("hello");
    const second = (await send("second")).items[0]!;
    const session = sessionOf(hello.chat.id);
    const edited = (await client.run("chat_edit", { item: second.id, text: "recall now" })).data as Turn;
    expect(texts(edited.items)).toEqual(["rewound:", "user:recall now", "agent:I remember: hello | recall now"]);
    expect(sessionOf(hello.chat.id)).not.toBe(session);
    if (agent.name === "claude") expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual(expect.arrayContaining(["--resume", session, "--fork-session", "--resume-session-at"]));
    // After the last turn, the branch has all of it; the chat carries on with its own.
    const branched = (await client.run("chat_branch", {})).data as { chat: ChatSummary };
    expect(texts(((await client.run("chat_send", { text: "recall branch", chat: branched.chat.id })).data as Turn).items).at(-1)).toBe("agent:I remember: hello | recall now | recall branch");
    expect(texts(((await client.run("chat_send", { text: "recall chat", chat: hello.chat.id })).data as Turn).items).at(-1)).toBe("agent:I remember: hello | recall now | recall chat");
  });

  test.runIf(agent.name === "codex")("a thread Codex no longer has starts over with a handoff", async () => {
    const first = await send("hello");
    await engine.close();
    appendFileSync(path.join(project, ".ohmygame/chats", `${first.chat.id}.jsonl`), `${JSON.stringify({ meta: { session: "gone-1" } })}\n`);
    await start();
    const reply = texts((await send("still there?")).items);
    expect(reply[0]).toBe("user:still there?");
    expect(reply[1]).toContain("You said: still there?");
    expect(reply[1]).toContain("Person: hello");
    expect(sessionOf(first.chat.id)).not.toBe("gone-1");
  });

  test("gets the person's MCP servers that are on, their values never in its arguments; a change starts it again", async () => {
    const servers = mcpServers(path.join(temp, "home"));
    servers.save(
      [
        { name: "files", enabled: true, command: "files-server", args: ["--root", "."], env: ["MCPTEST_TOKEN"], headers: [] },
        { name: "docs", enabled: true, url: "https://docs.example/mcp", env: [], headers: ["Authorization"] },
        { name: "off", enabled: false, command: "never", env: [], headers: [] },
      ],
      { files: { env: { MCPTEST_TOKEN: "token-1" } }, docs: { headers: { Authorization: "Bearer docs-2" } } },
    );
    await send("hello");
    const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
    const env = JSON.parse(readFileSync(`${argsFile}.env`, "utf8")) as Record<string, string>;
    agent.checkMcp(args, env);
    expect(args.join(" ")).not.toMatch(/token-1|docs-2|never/);
    // Turned off, it's gone from the next start, which the change brings about (the fake writes its arguments anew).
    servers.save(
      servers.list().map((server) => ({ ...server, enabled: false })),
      servers.values,
    );
    await send("again");
    expect(readFileSync(argsFile, "utf8")).not.toMatch(/files-server|docs\.example/);
  });

  test("gets the person's own instructions after OhMyGame's; a change starts it again", async () => {
    process.env.FAKE_CODEX_THREAD = path.join(temp, "thread.json");
    const told = () => agent.instructions(JSON.parse(readFileSync(argsFile, "utf8")) as string[]);
    try {
      await send("hello");
      expect(told()).not.toContain("The person's own instructions");
      await client.run("config_set", { key: "chat.instructions", value: "Reply in haiku." }, { yes: true });
      await send("again");
      expect(told()).toMatch(/\S\n\nThe person's own instructions for you:\nReply in haiku\.$/);
      const { chat } = (await client.run("chat_show")).data as { chat: ChatSummary };
      expect((await client.run("chat_instructions", { chat: chat.id })).data).toMatchObject({ agent: agent.title, instructions: expect.stringMatching(/omg/), own: "Reply in haiku." });
    } finally {
      delete process.env.FAKE_CODEX_THREAD;
    }
  });

  test("its permission requests become questions in the chat; always delegates natively and persists per project", async () => {
    await client.run("chat_start", { agent: agent.name, mode: "accept-edits" });
    const refused = await sendAndAsk("run the cleanup");
    expect(refused.question).toMatchObject({ title: "Run rm -rf build", detail: "Remove the build folder", always: true });
    await client.run("chat_answer", { question: refused.question.id, answer: "no" });
    expect(await refused.finish()).toMatch(agent.denied);

    const asked = await sendAndAsk("run it again");
    await client.run("chat_answer", { question: asked.question.id, answer: "always" });
    expect(await asked.finish()).toBe(agent.allowedAlways);
    const again = await send("run it once more");
    expect(again.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(texts(again.items).at(-1)).toBe(agent.allowedAgain);

    // Persisted in .ohmygame/permissions.json: a fresh chat in the same project skips prompting until cleared.
    const rules = ((await client.run("chat_permissions")).data as { rules: string[] }).rules;
    expect(rules.length).toBeGreaterThan(0);
    await client.run("chat_start", { agent: agent.name, mode: "accept-edits" });
    const nextChat = await send("run it once more");
    expect(nextChat.items.filter((item) => item.kind === "confirm")).toEqual([]);
    await client.run("chat_permissions", { clear: true });
    expect(((await client.run("chat_permissions")).data as { rules: string[] }).rules).toEqual([]);

    // It covers that whole command only: one that reads the same as far as a card shows it still asks.
    const long = `echo ${"x".repeat(300)}`;
    const first = await sendAndAsk(`run: ${long}`);
    await client.run("chat_answer", { question: first.question.id, answer: "always" });
    await first.finish();
    const more = await sendAndAsk(`run: ${long}; rm -rf ../other`);
    await client.run("chat_answer", { question: more.question.id, answer: "no" });
    expect(await more.finish()).toMatch(agent.denied);
  });

  test.runIf(agent.name === "claude")("chat_mode switches Claude Code's native permission mode live", async () => {
    await send("hello");
    expect(texts((await send("what mode")).items).at(-1)).toBe("agent:Mode: auto");
    await client.run("chat_mode", { mode: "accept-edits" });
    expect(texts((await send("what mode")).items).at(-1)).toBe("agent:Mode: acceptEdits");
    await client.run("chat_mode", { mode: "ask" });
    expect(texts((await send("what mode")).items).at(-1)).toBe("agent:Mode: manual");
    await client.run("chat_mode", { mode: "bypass" });
    expect(texts((await send("what mode")).items).at(-1)).toBe("agent:Mode: bypassPermissions");
  });

  test.runIf(agent.name === "codex")("Codex auto keeps on-request inside workspace-write, handles permissions/network approvals, uses MCP plugin prompts, and restarts on proxy change", async () => {
    const readPolicy = async () => {
      const reply = texts((await send("what policy")).items).at(-1)!;
      return JSON.parse(reply.replace(/^agent:Policy: /, "")) as {
        thread: { approvalPolicy?: string; sandbox?: string };
        turn: { approvalPolicy?: string; sandboxPolicy?: { type: string } };
      };
    };

    // 1. Default auto starts with on-request inside workspace-write so sandboxed commands can escalate and auto-approve (never sticky).
    expect(await readPolicy()).toEqual({ thread: { approvalPolicy: "on-request", sandbox: "workspace-write" }, turn: {} });
    const escalated = await send("run: toy mylist");
    expect(escalated.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(texts(escalated.items).at(-1)).toBe("agent:Allowed.");

    // 2. Switching among ask / accept-edits / auto never overrides workspaceWrite sandboxPolicy; leaving bypass restores the thread's resolved workspaceWrite policy.
    await client.run("chat_mode", { mode: "accept-edits" });
    expect((await readPolicy()).turn).toEqual({});
    await client.run("chat_mode", { mode: "ask" });
    expect((await readPolicy()).turn).toEqual({ approvalPolicy: "untrusted" });
    await client.run("chat_mode", { mode: "bypass" });
    expect((await readPolicy()).turn).toEqual({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    await client.run("chat_mode", { mode: "auto" });
    expect((await readPolicy()).turn).toEqual({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [project, "/extra/root"], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    });

    // 3. item/permissions/requestApproval auto-approves with turn scope in auto, discloses every read/write grant in title & step.target (for web cards), rejects undescribable grants, and stays revocable via chat_permissions --clear.
    const autoPerms = texts((await send("need perms")).items).at(-1)!;
    const autoPermsJson = JSON.parse(autoPerms.replace(/^agent:Permissions: /, "")) as { permissions: { network?: { enabled: boolean }; fileSystem?: { read: string[]; write: null } }; scope: string };
    expect(autoPermsJson.scope).toBe("turn");
    expect(autoPermsJson.permissions.network).toEqual({ enabled: true });
    expect(autoPermsJson.permissions.fileSystem?.read).toEqual([path.join(project, "../.toy")]);

    await client.run("chat_mode", { mode: "accept-edits" });
    const structured = await sendAndAsk("need structured perms");
    expect(structured.question).toMatchObject({
      title: "Allow network access; read ../r1, ../r2, ../r3; write ../w1, ../w2",
      detail: "Read configs and write outputs",
      always: true,
      step: { action: "other", name: "permissions", target: "network access; read ../r1, ../r2, ../r3; write ../w1, ../w2" },
    });
    await client.run("chat_answer", { question: structured.question.id, answer: "no" });
    expect((await structured.finish()).split("\n").at(-1)).toBe('Codex: Permissions: {"permissions":{},"scope":"turn"}');

    // Undescribable permission shapes fail closed without prompting or granting.
    expect(texts((await send("need unknown perms")).items).at(-1)).toBe('agent:Permissions: {"permissions":{},"scope":"turn"}');

    // Answering "always" grants turn scope backed by saved project rules, skips prompting on the next turn, and prompts again after chat_permissions --clear.
    const alwaysPerms = await sendAndAsk("need perms");
    expect(alwaysPerms.question).toMatchObject({
      title: "Allow network access; read ../.toy",
      detail: "Access Toy CLI config and proxy",
      always: true,
      step: { action: "other", name: "permissions", target: "network access; read ../.toy" },
    });
    await client.run("chat_answer", { question: alwaysPerms.question.id, answer: "always" });
    const alwaysPermsReply = (await alwaysPerms.finish()).split("\n").at(-1)!;
    expect(alwaysPermsReply).toContain('"scope":"turn"');
    expect(alwaysPermsReply).toContain('"network":{"enabled":true}');
    const repeatPerms = await send("need perms");
    expect(repeatPerms.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(texts(repeatPerms.items).at(-1)).toContain('"scope":"turn"');
    await client.run("chat_permissions", { clear: true });
    const afterClear = await sendAndAsk("need perms");
    await client.run("chat_answer", { question: afterClear.question.id, answer: "no" });
    expect((await afterClear.finish()).split("\n").at(-1)).toBe('Codex: Permissions: {"permissions":{},"scope":"turn"}');

    // 4. Commandless network approval formats the target host in both title and step.target.
    const askedNet = await sendAndAsk("need network");
    expect(askedNet.question).toMatchObject({ title: "Allow network access to api.toy.example", detail: "Connect to Toy API", always: false, step: { action: "other", name: "network", target: "api.toy.example" } });
    await client.run("chat_answer", { question: askedNet.question.id, answer: "yes" });
    expect((await askedNet.finish()).split("\n").at(-1)).toBe("Codex: Network: accept");

    // 5. MCP-based drivers receive MCP tool names in plugin instructions, @mentions, and panel chats (not `omg` CLI commands).
    mkdirSync(path.join(temp, "home", "plugins", "kit", "skills", "kit-maps"), { recursive: true });
    writeFileSync(path.join(temp, "home", "plugins", "kit", "omg-plugin.json"), JSON.stringify({ name: "kit", version: "1.0.0", description: "Maps", skills: "./skills" }));
    writeFileSync(path.join(temp, "home", "plugins", "kit", "skills", "kit-maps", "SKILL.md"), "---\nname: kit-maps\ndescription: Maps.\n---\n");
    writeFileSync(path.join(temp, "home", "plugins.json"), JSON.stringify({ plugins: { test: {}, project: {}, kit: {} } }));
    writeFileSync(path.join(project, "ohmygame.json"), JSON.stringify({ plugins: ["test", "project"] }));
    const { chat } = (await client.run("chat_show")).data as { chat: ChatSummary };
    const { instructions } = (await client.run("chat_instructions", { chat: chat.id })).data as { instructions: string };
    expect(instructions).toContain("Project plugins: project (project_");
    expect(instructions).toContain("test (test_drop_events");
    expect(instructions).toContain("Call these via the ohmygame MCP tools (`plugin_list` for all plugins, `panels` for open plugin panels).");
    expect(instructions).not.toContain("Run `omg <plugin>`");

    const mentioned = texts((await send("try @project and @kit or @kit-maps")).items).at(-1)!;
    expect(mentioned).toContain("- @project is the plugin project; its MCP tools: `project_");
    expect(mentioned).toContain('- @kit is the plugin kit (bundled Skill: `skill_show` ({"name":"kit-maps","plugin":"kit"}))');
    expect(mentioned).toContain('- @kit-maps is the Skill kit-maps (from plugin kit; read it with `skill_show` ({"name":"kit-maps","plugin":"kit"})): use it');

    const panelChat = (await client.run("chat_start", { agent: "codex", panel: "project/board" })).data as ChatSummary;
    const panelReply = texts((await send("check panel", { chat: panelChat.id })).items).at(-1)!;
    expect(panelReply).toContain("the `panels` MCP tool says what it shows now. Its MCP tools: `project_");

    // 6. Changing network.proxy / network.bypass restarts idle Codex processes so the next turn inherits the new proxy env.
    try {
      await client.run("config_set", { key: "network.proxy", value: "http://127.0.0.1:17890" }, { yes: true });
      await client.run("config_set", { key: "network.bypass", value: "toy.internal" }, { yes: true });
      const withProxy = texts((await send("what proxy")).items).at(-1)!;
      expect(withProxy).toContain("agent:Proxy: http://127.0.0.1:17890|");
      expect(withProxy).toContain("toy.internal");
    } finally {
      await client.run("config_unset", { key: "network.proxy" }, { yes: true }).catch(() => {});
      await client.run("config_unset", { key: "network.bypass" }, { yes: true }).catch(() => {});
    }
  });

  test("plan mode makes a turn that proposes a plan and changes nothing; the next message works again", async () => {
    const planned = await client.run("chat_send", { text: "make the jump higher", plan: true });
    const items = (planned.data as Turn).items;
    expect(items[0]).toMatchObject({ kind: "user", text: "make the jump higher", plan: true });
    expect(items.find((item) => item.kind === "plan")).toMatchObject({ text: expect.stringMatching(/^# Plan\n\n1\. Read make the jump higher\n2\. Change it/) });
    expect(withoutUsage(planned.text)).toMatch(new RegExp(`^${agent.title}'s plan:\n {2}\\| # Plan\n`));
    expect(withoutUsage(planned.text).split("\n").at(-1)).toBe(agent.planned);
    expect(planned.text).not.toContain("ExitPlanMode");
    expect((await client.run("chat_show")).text).toContain("]: make the jump higher [plan mode]");
    // Out of plan mode again, and into it again.
    expect(texts((await send("what mode")).items).at(-1)).toBe(`agent:Mode: ${agent.working}`);
    expect((await client.run("chat_send", { text: "now the enemies", plan: true })).text).toContain("1. Read now the enemies");
    if (agent.name === "codex") {
      const blockedEdit = (await client.run("chat_send", { text: "try file edit", plan: true })).data as Turn;
      expect(blockedEdit.items.some((item) => item.kind === "confirm")).toBe(false);
      expect(blockedEdit.items.find((item) => item.kind === "plan")).toMatchObject({ text: expect.stringContaining("(fileChange=decline)") });
    }
    expect(texts((await send("what mode")).items).at(-1)).toBe(`agent:Mode: ${agent.working}`);
    // Its to-do list is one item a turn, as it last said it (TodoWrite, turn/plan/updated), not a step.
    const todo = await client.run("chat_send", { text: "make a to-do" });
    expect((todo.data as Turn).items.filter((item) => item.kind === "todos" || item.kind === "tool")).toEqual([expect.objectContaining({ kind: "todos", todos: [{ text: "Draw the map", status: "done" }, { text: "Add the enemies", status: "running" }] })]);
    expect(todo.text).toContain("  To do (1/2 done):\n    [x] Draw the map\n    [>] Add the enemies");
  });

  test("its subscription windows are read from its program, with no model request", async () => {
    const read = await client.run("chat_limits", { agent: agent.name });
    const [limits] = (read.data as { agents: { limits: AgentLimit[] }[] }).agents;
    expect(limits!.limits.map((limit) => [limit.id, limit.usedPercent, limit.windowMinutes])).toEqual(agent.limits);
    expect(limits!.limits.every((limit) => limit.resetsAt! > Date.now() / 1000)).toBe(true);
    expect(read.text).toMatch(new RegExp(`^${agent.title}  5-hour \\d+% used \\(resets in \\d+h \\d+m\\) · weekly \\d+% used \\(resets in \\dd \\d+h\\)$`));
  });

  test.runIf(agent.name === "codex")("every turn ends when its answer, start and end come in one piece", async () => {
    process.env.FAKE_CODEX_ONE_WRITE = "1";
    try {
      for (const text of ["one", "two", "three"]) expect(texts((await send(text)).items).at(-1)).toBe(`agent:You said: ${text}`);
    } finally {
      delete process.env.FAKE_CODEX_ONE_WRITE;
    }
  });

  test("a request it tries again by itself streams as one transient note on SSE, clears on recovery, and stays out of .jsonl", async () => {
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
    const turn = await send("busy");
    await vi.waitFor(() => expect(retryEvents.some((item) => item.kind === "note" && item.text === "")).toBe(true));
    controller.abort();
    await reading.catch(() => {});
    expect(new Set(retryEvents.map((item) => item.id)).size).toBe(1);
    expect(retryEvents.map((item) => (item.kind === "note" ? item.text : ""))).toContain(agent.retryDetail);
    expect(retryEvents.at(-1)).toMatchObject({ about: "retrying", text: "" });
    expect(turn.items.filter((item) => item.kind === "note")).toEqual([]);
    expect(texts(turn.items).at(-1)).toBe("agent:You said: busy");
    const jsonl = readFileSync(path.join(project, ".ohmygame/chats", `${turn.chat.id}.jsonl`), "utf8");
    expect(jsonl).not.toContain('"retrying"');
  });

  test.runIf(agent.name === "codex")("Codex parity: preserves fileChange diff & partial failure (#1364), imports inline imageGeneration (#318), and steers/falls back async questions (#1076)", async () => {
    // 1. fileChange preserves change.diff on success and surfaces partial failure on failed batch.
    const edited = await send("edit");
    const editTool = edited.items.find((item): item is Extract<ChatItem, { kind: "tool" }> => item.kind === "tool");
    expect(editTool).toMatchObject({ status: "done", title: "Edited notes.txt" });
    expect(editTool?.detail).toContain("Added notes.txt");
    expect(editTool?.detail).toContain("+notes");

    const partial = await send("edit partial");
    const partialTool = partial.items.find((item): item is Extract<ChatItem, { kind: "tool" }> => item.kind === "tool");
    expect(partialTool).toMatchObject({ status: "failed", title: "Edited ok.txt, bad.txt" });
    expect(partialTool?.detail).toContain("partially failed");
    expect(partialTool?.detail).toContain("bad.txt (failed: permission denied)");

    // 2. Built-in imageGeneration in a Codex chat turn saves the PNG under .ohmygame/media/codex/ and attaches it to the step.
    const drawn = await send("draw inline");
    const imgTool = drawn.items.find((item): item is Extract<ChatItem, { kind: "tool" }> => item.kind === "tool");
    expect(imgTool).toMatchObject({ status: "done", title: "Generated an image", step: { action: "other", name: "codex_image" } });
    expect(imgTool?.files).toHaveLength(1);
    expect(imgTool?.files?.[0]).toMatch(/^\.ohmygame\/media\/codex\/codex-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    expect(existsSync(path.join(project, imgTool!.files![0]!))).toBe(true);

    // 3a. Async requestUserInput (`delivery === "async"`, `AsyncUserInputQuestion[]`): answering steers the active turn via turn/steer (no auto-answer timer).
    const seenQuestions: ChatItem[] = [];
    const controller = new AbortController();
    const watching = (async () => {
      for await (const event of client.events({ signal: controller.signal })) {
        if (event.type === "chat.item") {
          const item = (event.data as { item: ChatItem }).item;
          if (item.kind === "questions") seenQuestions.push(item);
        }
      }
    })();
    const pendingSteer = client.run("chat_send", { text: "async ask" });
    await vi.waitFor(() => expect(seenQuestions.length).toBeGreaterThan(0));
    const asyncCard = seenQuestions[0] as Extract<ChatItem, { kind: "questions" }>;
    expect(asyncCard).toMatchObject({
      kind: "questions",
      questions: [{ id: "0", question: "Which genre?", other: true, options: [{ label: "Action (Recommended)" }, { label: "Puzzle" }] }],
    });
    expect(asyncCard.answerAt).toBeUndefined();
    await client.run("chat_answer", { question: asyncCard.id, answers: { "0": ["Puzzle"] } });
    const steeredTurn = (await pendingSteer).data as Turn;
    expect(texts(steeredTurn.items).at(-1)).toContain('Async steered: [{"question":"Which genre?","answer":"Puzzle"}]');
    // Answered async question does not duplicate the raw fallback message text.
    expect(steeredTurn.items.filter((item) => item.kind === "agent" && item.text.includes("Which genre should we make?"))).toEqual([]);

    // 3b. Async question whose `questions` only arrive on `item/completed` buffers deltas until completion without duplicating text.
    const beforeLate = seenQuestions.length;
    const pendingLate = client.run("chat_send", { text: "async ask late" });
    await vi.waitFor(() => expect(seenQuestions.length).toBeGreaterThan(beforeLate));
    const lateCard = seenQuestions[beforeLate] as Extract<ChatItem, { kind: "questions" }>;
    await client.run("chat_answer", { question: lateCard.id, answers: { "0": ["Action (Recommended)"] } });
    const lateTurn = (await pendingLate).data as Turn;
    expect(texts(lateTurn.items).at(-1)).toContain('Async steered: [{"question":"Which genre?","answer":"Action (Recommended)"}]');
    expect(lateTurn.items.filter((item) => item.kind === "agent" && item.text.includes("Which genre should we make?"))).toEqual([]);

    // 3c. Plain async update without questions renders normally once completed.
    const asyncNote = await send("async note");
    expect(asyncNote.items.some((item) => item.kind === "agent" && item.text === "Working locally first.")).toBe(true);
    expect(asyncNote.items.filter((item) => item.kind === "questions")).toEqual([]);

    // 3d. Async question unanswered when the turn ends leaves the message Codex sent readable in the chat.
    const unanswered = await send("async ask quick");
    expect(unanswered.items.some((item) => item.kind === "agent" && item.text.includes("Which genre should we make?"))).toBe(true);

    controller.abort();
    await watching.catch(() => {});
  });

  test.runIf(agent.name === "claude")("Claude Code falls back to list_models when initialize returns empty models (#1087)", async () => {
    process.env.FAKE_CLAUDE_LIST_MODELS = "1";
    try {
      const { models } = (await client.run("chat_models", { agent: "claude", refresh: true })).data as { models: ChatModel[] };
      expect(models.map((each) => each.id)).toEqual(["default", "sonnet"]);
    } finally {
      delete process.env.FAKE_CLAUDE_LIST_MODELS;
    }
  });

  test("an effort level is kept for later messages; another model starts at its own, and default goes back to it", async () => {
    const { models } = (await client.run("chat_models", { agent: agent.name })).data as { models: ChatModel[] };
    expect(models.map((model) => model.efforts)).toEqual(agent.models.map(() => agent.efforts));
    expect(models.map((model) => model.defaultEffort)).toEqual(agent.models.map(() => agent.listedEffort));
    expect(texts((await send("what effort")).items).at(-1)).toBe(`agent:Effort: ${agent.ownEffort}`);
    const set = (await client.run("chat_send", { text: "what effort", effort: "low" })).data as Turn;
    expect([texts(set.items).at(-1), set.chat.effort]).toEqual(["agent:Effort: low", "low"]);
    expect(texts((await send("what effort now")).items).at(-1)).toBe("agent:Effort: low");
    // A level the model doesn't have is refused before it goes.
    expect(await failure(client.run("chat_send", { text: "what effort", effort: "turbo" }))).toMatchObject({ code: "invalid_input", message: expect.stringContaining(`thinks at ${agent.efforts.join(", ")}, or "default"; not turbo.`) });
    const moved = (await client.run("chat_send", { text: "what effort", model: agent.models[1] })).data as Turn;
    expect([texts(moved.items).at(-1), moved.chat.effort]).toEqual([`agent:Effort: ${agent.ownEffort}`, undefined]);
    await client.run("chat_send", { text: "what effort", effort: "medium" });
    const back = (await client.run("chat_send", { text: "what effort", effort: "default" })).data as Turn;
    expect([texts(back.items).at(-1), back.chat.effort]).toEqual([`agent:Effort: ${agent.ownEffort}`, undefined]);
  });

  test("a speed tier is kept for later messages; another model resets it, standard overrides defaults, and default goes back", async () => {
    const { models } = (await client.run("chat_models", { agent: agent.name })).data as { models: ChatModel[] };
    const firstTier = agent.name === "codex" ? "priority" : "fast";
    if (agent.name === "codex") {
      expect(models[0]?.speeds).toEqual([
        { id: "priority", label: "Fast", description: "2x speed, increased usage" },
        { id: "ultrafast", label: "Ultra Fast", description: "4x speed, higher usage" },
      ]);
      expect(models[1]?.speeds).toEqual([{ id: "priority", label: "Fast", description: "2x speed, increased usage" }]);
    } else {
      expect(models[0]?.speeds).toEqual([{ id: "fast", label: "Fast" }]);
      expect(models[1]?.speeds).toBeUndefined();
    }
    expect(texts((await send("what speed")).items).at(-1)).toBe("agent:Speed: its own");
    const set = (await client.run("chat_send", { text: "what speed", speed: firstTier })).data as Turn;
    expect([texts(set.items).at(-1), set.chat.speed]).toEqual([`agent:Speed: ${firstTier}`, firstTier]);
    expect(texts((await send("what speed now")).items).at(-1)).toBe(`agent:Speed: ${firstTier}`);
    if (agent.name === "codex") {
      const ultra = (await client.run("chat_send", { text: "what speed", speed: "ultrafast" })).data as Turn;
      expect([texts(ultra.items).at(-1), ultra.chat.speed]).toEqual(["agent:Speed: ultrafast", "ultrafast"]);
    }
    // An unsupported tier is refused before it goes.
    expect(await failure(client.run("chat_send", { text: "what speed", speed: "warp" }))).toMatchObject({ code: "invalid_input" });
    // Switching models clears speed back to the new model's default.
    const moved = (await client.run("chat_send", { text: "what speed", model: agent.models[1] })).data as Turn;
    expect([texts(moved.items).at(-1), moved.chat.speed]).toEqual(["agent:Speed: its own", undefined]);
    // Standard explicitly overrides an agent default (Codex sends serviceTierForTurn "default", Claude sends fastMode false); default clears it.
    const std = (await client.run("chat_send", { text: "what speed", model: agent.models[0], speed: "standard" })).data as Turn;
    expect([texts(std.items).at(-1), std.chat.speed]).toEqual([agent.name === "codex" ? "agent:Speed: default" : "agent:Speed: standard", "standard"]);
    const back = (await client.run("chat_send", { text: "what speed", speed: "default" })).data as Turn;
    expect([texts(back.items).at(-1), back.chat.speed]).toEqual(["agent:Speed: its own", undefined]);
    if (agent.name === "claude") {
      // #1680: Claude Code's initialize fast_mode_state and fast_mode_disabled_reason must survive into listModels().
      const prevState = process.env.FAKE_CLAUDE_FAST_MODE_STATE;
      const prevDisabled = process.env.FAKE_CLAUDE_FAST_MODE_DISABLED_REASON;
      try {
        process.env.FAKE_CLAUDE_FAST_MODE_STATE = "on";
        process.env.FAKE_CLAUDE_FAST_MODE_DISABLED_REASON = "none";
        await engine.close();
        await start();
        const enabled = ((await client.run("chat_models", { agent: "claude" })).data as { models: ChatModel[] }).models;
        expect(enabled[0]).toMatchObject({ speeds: [{ id: "fast", label: "Fast" }], defaultSpeed: "fast" });

        process.env.FAKE_CLAUDE_FAST_MODE_STATE = "off";
        process.env.FAKE_CLAUDE_FAST_MODE_DISABLED_REASON = "org_disabled";
        // Cached list keeps the prior answer until `refresh: true` re-queries the agent's program.
        const cached = ((await client.run("chat_models", { agent: "claude" })).data as { models: ChatModel[] }).models;
        expect(cached[0]?.defaultSpeed).toBe("fast");
        const blocked = ((await client.run("chat_models", { agent: "claude", refresh: true })).data as { models: ChatModel[] }).models;
        expect(blocked[0]?.speeds).toBeUndefined();
        expect(blocked[0]?.defaultSpeed).toBeUndefined();
      } finally {
        if (prevState === undefined) delete process.env.FAKE_CLAUDE_FAST_MODE_STATE;
        else process.env.FAKE_CLAUDE_FAST_MODE_STATE = prevState;
        if (prevDisabled === undefined) delete process.env.FAKE_CLAUDE_FAST_MODE_DISABLED_REASON;
        else process.env.FAKE_CLAUDE_FAST_MODE_DISABLED_REASON = prevDisabled;
      }
    }
  });

  test("its questions with choices become a card; the answers or a skip go back to it", async () => {
    const asked = await sendAndAsk("choose a style", "questions");
    const card = asked.question as ChatItem & { kind: "questions" };
    expect(card.questions.map((question) => [question.id, question.header, Boolean(question.multiple), question.other])).toEqual(
      agent.questions.ids.map((id, index) => [id, ["Style", agent.name === "claude" ? "Levels" : "Name"][index], agent.questions.multiple[index], agent.questions.other[index]]),
    );
    expect(card.questions[0]!.options[0]).toEqual({ label: "Pixel art", description: "Small sprites, sharp edges" });
    expect((await client.run("chat_show")).data).toMatchObject({ chat: { status: "waiting" } });
    // Every question needs an answer, from its options unless it takes the person's own.
    expect(await failure(client.run("chat_answer", { question: card.id, answers: { [card.questions[0]!.id]: ["Hand-drawn"] } }))).toMatchObject({ code: "invalid_input" });
    expect(await failure(client.run("chat_answer", { question: card.id, answer: "yes" }))).toMatchObject({ code: "invalid_input" });
    await client.run("chat_answer", { question: card.id, answers: agent.questions.answers });
    const said = await asked.finish();
    expect(said.split("\n").at(-1)).toBe(agent.questions.reply);
    // Claude Code's tool call is the card, not a tool line too.
    expect(said).not.toContain("AskUserQuestion");
    expect(said).toContain(`? [${card.id}${card.questions.length > 1 ? ` ${card.questions[0]!.id}` : ""}] Which art style? (Pixel art / Hand-drawn / your own): ${agent.questions.answers[card.questions[0]!.id as never]![0]}`);

    const skipped = await sendAndAsk("choose again", "questions");
    await client.run("chat_answer", { question: skipped.question.id, skip: true });
    expect((await skipped.finish()).split("\n").at(-1)).toBe(agent.questions.skipped);
    expect(((await client.run("chat_show")).data as { items: ChatItem[] }).items.find((item) => item.id === skipped.question.id)).toMatchObject({ skipped: true });

    // Stopping skips them too.
    const stopped = await sendAndAsk("choose once more", "questions");
    await client.run("chat_stop");
    await stopped.finish();
    expect(((await client.run("chat_show")).data as { items: ChatItem[] }).items.find((item) => item.id === stopped.question.id)).toMatchObject({ skipped: true });
    if (agent.name === "codex") {
      // A secret isn't asked in the chat: Codex hears no answer.
      expect(withoutUsage((await client.run("chat_send", { text: "choose a secret" })).text).split("\n").at(-1)).toBe("Codex: Answers: {}");
    }
  });

  test("stopping interrupts the turn; a crash is told in the chat and the next message starts it again", async () => {
    const response = await client.call("chat_send", { text: "slow please" }, { wait: 300 });
    expect("job" in response).toBe(true);
    // Stopped once it is streaming, so there is a turn on the agent's side to cancel.
    for (let tries = 0; tries < 500; tries++) {
      if (texts(((await client.run("chat_show")).data as { items: ChatItem[] }).items).some((text) => text.startsWith("agent:"))) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await client.run("chat_stop");
    const job = (response as { job: JobState }).job;
    const done = await client.job(job.id, 10_000);
    expect("result" in done && withoutUsage(done.result.text)).toMatch(new RegExp(`^${agent.title}: 1\n.*\n {2}— Stopped\\.$`, "s"));

    const crashed = await client.run("chat_send", { text: "die now" }).catch((cause: EngineCallError) => cause.body);
    expect(crashed).toMatchObject({ code: "failed", message: `${agent.title} quit (3): boom: the fake ran out of luck` });
    expect(texts((await send("hello again")).items)).toEqual(["user:hello again", "agent:You said: hello again"]);
  });

  test.runIf(agent.name === "codex")("a message sent now goes into Codex's turn running (turn/steer)", async () => {
    process.env.FAKE_CODEX_ONE_WRITE = "1";
    try {
      const turn = await client.call("chat_send", { text: "slow please" }, { wait: 0 });
      for (let tries = 0; tries < 500; tries++) {
        const shown = await client.run("chat_show").catch((cause: { body?: { code?: string } }) => {
          if (cause.body?.code === "not_found") return { data: { items: [] } };
          throw cause;
        });
        if (texts((shown.data as { items: ChatItem[] }).items).some((text) => text.startsWith("agent:"))) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const queued = await client.call("chat_send", { text: "also this" }, { wait: 0 });
      for (let tries = 0; tries < 500 && !((await client.run("chat_show")).data as { chat: ChatSummary }).chat.queued; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await client.run("chat_send_now", { id: "q1" })).data).toMatchObject({ steered: true });
      const [a, b] = await Promise.all([client.job((turn as { job: JobState }).job.id, 10_000), client.job((queued as { job: JobState }).job.id, 10_000)]);
      const items = "result" in a ? (a.result.data as Turn).items : [];
      expect(texts(items).filter((text) => !text.startsWith("agent:1"))).toEqual(["user:slow please", "user:also this", "agent:You also said: also this"]);
      expect(items.find((item) => item.kind === "user" && item.text === "also this")).toMatchObject({ steered: true });
      expect("result" in b && texts((b.result.data as Turn).items)).toEqual(texts(items));
    } finally {
      delete process.env.FAKE_CODEX_ONE_WRITE;
    }
  });

  test("without the agent the chat says how to fix it", async () => {
    await engine.close();
    await start([path.join(temp, "no-agent")]);
    const failed = await client.run("chat_send", { text: "hi" }).catch((cause: EngineCallError) => cause.body);
    // Not there at all: said as not installed, with how to install it and sign in.
    expect(failed).toMatchObject({ code: "failed", message: expect.stringMatching(new RegExp(`^${agent.title} isn't installed on this computer\\. Install it with .+ and sign in with .+, or set ${agent.setting} to where it is\\.$`)) });
  });

  // Calls an agent makes from a chat.
  test("spending from a chat waits for the person there, whatever the agent passes", async () => {
    await client.run("chat_start", { agent: agent.name, mode: "accept-edits" });
    const yes = await sendAndAsk("spend some money");
    expect(yes.question).toMatchObject({ title: "Spend credits: omg test slow", detail: "Model: Test model", always: true });
    await client.run("chat_answer", { question: yes.question.id, answer: "yes" });
    expect(await yes.finish()).toMatch(agent.spent);

    const no = await sendAndAsk("spend some more");
    await client.run("chat_answer", { question: no.question.id, answer: "no" });
    const said = await no.finish();
    expect(said).toContain(agent.refusedSpend);
    expect(said).toContain("The person said no to omg test slow in the chat.");

    // "Always" lets the same entry spend for the rest of the chat without asking.
    const always = await sendAndAsk("spend it all");
    await client.run("chat_answer", { question: always.question.id, answer: "always" });
    expect(await always.finish()).toMatch(agent.spent);
    const quiet = await send("spend once more");
    expect(quiet.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(texts(quiet.items).at(-1)).toMatch(/said: Done after 10 ms$/);
  });

  test("always answers the same entry's other open questions too", async () => {
    // An agent starts several generations at once (H9): each asks, and one "always" covers them all.
    const turn = await client.call("chat_send", { text: "slow", mode: "accept-edits" }, { wait: 0 });
    const id = await waitWorkingChat();
    const spend = (ms = 10) =>
      fetch(`${engine.url}/v1/call/test_slow`, {
        method: "POST",
        headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-cwd": encodeURIComponent(project), "x-omg-chat": id },
        body: JSON.stringify({ ms }),
      }).then((response) => response.json());
    const openQuestions = async () => ((await client.run("chat_show")).data as { items: ChatItem[] }).items.filter((item) => item.kind === "confirm" && !item.answer);
    // A call that can't run fails before it asks: nobody should say yes to it.
    expect(await spend(404)).toMatchObject({ ok: false, error: { code: "not_found", message: "No test model 404." } });
    expect(await openQuestions()).toEqual([]);
    // A call that costs nothing beyond what the person has runs without asking.
    expect(await spend(0)).toMatchObject({ ok: true });
    expect(await openQuestions()).toEqual([]);
    let open: ChatItem[] = [];

    const both = Promise.all([spend(), spend()]);
    open = [];
    for (let tries = 0; tries < 500 && open.length < 2; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      open = await openQuestions();
    }
    expect(open).toHaveLength(2);
    await client.run("chat_answer", { question: open[0]!.id, answer: "always" });
    expect(await both).toMatchObject([{ ok: true }, { ok: true }]);
    const { items } = (await client.run("chat_show")).data as { items: ChatItem[] };
    expect(items.filter((item) => item.kind === "confirm").map((item) => item.kind === "confirm" && item.answer)).toEqual(["always", "always"]);
    await client.run("chat_stop");
    if ("job" in turn) await client.job(turn.job.id, 10_000);
  });

  test("auto answers the agent's questions and spending yes, and leaves publishing to the person", async () => {
    // A question already open is answered when auto turns on.
    await client.run("chat_start", { agent: agent.name, mode: "accept-edits" });
    const open = await sendAndAsk("spend some money");
    expect(((await client.run("chat_auto", { state: "on" })).data as { chat: ChatSummary }).chat).toMatchObject({ auto: true });
    expect(await open.finish()).toMatch(agent.spent);
    const quiet = await send("spend some more");
    expect(quiet.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(texts(quiet.items).at(-1)).toMatch(/said: Done after 10 ms$/);

    // Preview without ?yes=1 stays read-only inside a chat (even in auto or bypass): no confirm card, no publish.
    const turn = await client.call("chat_send", { text: "slow" }, { wait: 0 });
    const id = await waitWorkingChat();
    const previewOnly = await fetch(`${engine.url}/v1/call/test_publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-cwd": encodeURIComponent(project), "x-omg-chat": id },
      body: JSON.stringify({ title: "Moon" }),
    });
    expect(previewOnly.status).toBe(428);
    expect(await previewOnly.json()).toMatchObject({ ok: false, confirm: { text: "Would publish “Moon” publicly.", data: { title: "Moon" } } });
    expect(((await client.run("chat_show")).data as { items: ChatItem[] }).items.filter((item) => item.kind === "confirm" && !item.answer)).toEqual([]);

    // Requesting execution (?yes=1) in auto still asks before publishing.
    const published = fetch(`${engine.url}/v1/call/test_publish?yes=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-cwd": encodeURIComponent(project), "x-omg-chat": id },
      body: JSON.stringify({ title: "Moon" }),
    }).then((response) => response.json());
    let asked: ChatItem | undefined;
    for (let tries = 0; tries < 500 && !asked; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      asked = ((await client.run("chat_show")).data as { items: ChatItem[] }).items.find((item) => item.kind === "confirm" && !item.answer);
    }
    expect(asked).toMatchObject({ title: 'Make public: omg test publish "Moon"' });
    await client.run("chat_answer", { question: asked!.id, answer: "no" });
    expect(await published).toMatchObject({ ok: false });

    // Bypass skips all confirmations on execution (?yes=1), including publishing, while preview without ?yes=1 still never runs.
    expect(((await client.run("chat_mode", { mode: "bypass" })).data as { chat: ChatSummary }).chat).toMatchObject({ permission: "bypass", auto: true });
    const bypassPreview = await fetch(`${engine.url}/v1/call/test_publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-cwd": encodeURIComponent(project), "x-omg-chat": id },
      body: JSON.stringify({ title: "Mars" }),
    });
    expect(bypassPreview.status).toBe(428);
    const bypassed = await fetch(`${engine.url}/v1/call/test_publish?yes=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-cwd": encodeURIComponent(project), "x-omg-chat": id },
      body: JSON.stringify({ title: "Mars" }),
    }).then((response) => response.json());
    expect(bypassed).toMatchObject({ ok: true, result: { text: "Published “Mars”." } });
    await client.run("chat_stop");
    if ("job" in turn) await client.job(turn.job.id, 10_000);

    // Off again, it asks.
    await client.run("chat_auto", { state: "off" });
    const again = await sendAndAsk("spend it all");
    await client.run("chat_answer", { question: again.question.id, answer: "yes" });
    expect(await again.finish()).toMatch(agent.spent);
  });

  test("an agent can't answer a chat's questions, and outside a chat nothing changes", async () => {
    await client.run("chat_start", { agent: agent.name, mode: "accept-edits" });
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

  if (agent.name === "codex") {
    test("handles Codex mcpServer/elicitation/request with explicit human confirmation, typed forms, URL sanitization, and safe declines", async () => {
      // Even in bypass mode, MCP elicitation approvals must NEVER auto-approve or auto-resolve on mode switches.
      await client.run("chat_start", { agent: "codex", mode: "bypass" });
      const approve = await sendAndAsk("elicit approve");
      expect(approve.question.always).toBe(false);
      expect(approve.question.title).toContain("computer_use");
      expect(approve.question.detail).toContain("Bundle ID: company.thebrowser.dia");
      expect(approve.question.detail).toContain("https://www.bilibili.com");
      // Switching permission mode while an explicit elicitation is open must NOT auto-resolve it.
      await client.run("chat_mode", { mode: "auto" });
      await client.run("chat_mode", { mode: "bypass" });
      await client.run("chat_answer", { question: approve.question.id, answer: "yes" });
      expect(await approve.finish()).toContain('Codex: Elicit: {"action":"accept","content":{}}');

      // Declining returns { action: "decline" }.
      const declined = await sendAndAsk("elicit approve");
      await client.run("chat_answer", { question: declined.question.id, answer: "no" });
      expect(await declined.finish()).toContain('Codex: Elicit: {"action":"decline"}');

      // Single-select form with "(Recommended)" would normally arm chat.answerAfter; explicit mode disables auto-answering.
      const single = await sendAndAsk("elicit single", "questions");
      expect(single.question.answerAt).toBeUndefined();
      expect(single.question.questions[0]!.question).toContain("[browser_use]");
      expect(single.question.questions[0]!.question).toContain("Choose browser access scope");
      await client.run("chat_answer", {
        question: single.question.id,
        answers: { [single.question.questions[0]!.id]: ["This turn (Recommended)"] },
      });
      expect(await single.finish()).toContain('Codex: ElicitSingle: {"action":"accept","content":{"scope":"turn"}}');

      // Typed standard form maps synthetic question IDs back to wire keys and typed values.
      const form = await sendAndAsk("elicit form", "questions");
      expect(form.question.answerAt).toBeUndefined();
      const [qAllow, qScope, qRetries, qNote] = form.question.questions;
      expect(qAllow!.question).toContain("[browser_use]");
      await client.run("chat_answer", {
        question: form.question.id,
        answers: {
          [qAllow!.id]: ["Yes"],
          [qScope!.id]: ["This turn"],
          [qRetries!.id]: ["3"],
          [qNote!.id]: ["ok"],
        },
      });
      expect(await form.finish()).toContain('Codex: ElicitForm: {"action":"accept","content":{"allow":true,"scope":"turn","retries":3,"note":"ok"}}');

      // Skipping a form returns { action: "cancel" }.
      const cancelled = await sendAndAsk("elicit form", "questions");
      await client.run("chat_answer", { question: cancelled.question.id, skip: true });
      expect(await cancelled.finish()).toContain('Codex: ElicitForm: {"action":"cancel"}');

      // Unsupported URL handoff, userVerification, dangerous prototype keys, and foreign-thread requests decline cleanly without prompting.
      expect(texts((await send("elicit url")).items).at(-1)).toBe('agent:ElicitUrl: {"action":"decline"}');
      expect(texts((await send("elicit verify")).items).at(-1)).toBe('agent:ElicitVerify: {"action":"decline"}');
      expect(texts((await send("elicit unsafe-key")).items).at(-1)).toBe('agent:ElicitUnsafeKey: {"action":"decline"}');
      expect(texts((await send("elicit foreign")).items).at(-1)).toBe('agent:ElicitForeign: {"action":"decline"}');
    });
  }
});

// Pi (M25 task 4) is the real one that comes with Next, talking to a fake model (test/fakes.ts `fakeModel`).
test("closing a stuck agent waits for the forced process-tree stop after the wrapper exits", async () => {
  const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const agent = new AgentProcess(child, { title: "Agent", notRun: (error) => error.message, record: () => {}, exited: () => {} });
  let finish!: () => void;
  const stopping = new Promise<void>((resolve) => (finish = resolve));
  const kill = vi.spyOn(processes, "killProcessTree").mockImplementation(() => {
    child.emit("exit", null, "SIGKILL");
    return stopping;
  });

  vi.useFakeTimers();
  try {
    let closed = false;
    const closing = agent.close(false).then(() => (closed = true));
    await vi.runOnlyPendingTimersAsync();
    expect(kill).toHaveBeenCalledWith(child, { force: true });
    expect(closed).toBe(false);
    finish();
    await closing;
  } finally {
    finish();
    vi.useRealTimers();
    kill.mockRestore();
  }
});

describe("Pi", () => {
  let model: FakeModel;

  async function start(drivers: Record<string, AgentDriver> = { pi: piDriver() }) {
    engine = await startEngine({ home: path.join(temp, "home"), testEntries: true, modules: [projectModule(), providersModule(), chatModule({ drivers })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
  }

  // Keys this computer's own environment may have for real providers stay out of these tests.
  const outside: Record<string, string | undefined> = {};
  beforeAll(async () => {
    model = await fakeModel();
    process.env.FAKE_MODEL_KEY = "test-key";
    for (const provider of PROVIDERS) {
      if (!provider.pi?.env) continue;
      outside[provider.pi.env] = process.env[provider.pi.env];
      delete process.env[provider.pi.env];
    }
  });
  afterAll(async () => {
    delete process.env.FAKE_MODEL_KEY;
    for (const [name, value] of Object.entries(outside)) if (value !== undefined) process.env[name] = value;
    await model.close();
  });

  beforeEach(async () => {
    temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-chat-pi-")));
    project = path.join(temp, "game");
    mkdirSync(project);
    writeFileSync(path.join(project, "ohmygame.json"), "{}\n");
    // Pi's settings are the engine's: its models file names the key's variable, never the key.
    const settings = path.join(temp, "home/pi");
    mkdirSync(settings, { recursive: true });
    // Fake Two and Fake Three think, at the levels Pi offers a model that names no others.
    const models = [
      { id: "fake-1", name: "Fake One" },
      { id: "fake-2", name: "Fake Two", reasoning: true },
      { id: "fake-3", name: "Fake Three", reasoning: true },
    ].map((each) => ({ ...each, input: ["text", "image"] }));
    writeFileSync(path.join(settings, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "$FAKE_MODEL_KEY", models } } }));
    writeFileSync(path.join(settings, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-1", defaultThinkingLevel: "medium", retry: { enabled: true, maxRetries: 2, baseDelayMs: 20 } }));
    model.requests.length = 0;
    await start();
  });

  afterEach(async () => {
    await engine.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  });

  test("lists its models, starts on one, switches mid-chat, and takes pictures", async () => {
    const { models } = (await client.run("chat_models", { agent: "pi" })).data as { models: ChatModel[] };
    expect(models).toEqual([
      { id: "fake/fake-1", title: "Fake One", description: "fake", default: true },
      { id: "fake/fake-2", title: "Fake Two", description: "fake", efforts: ["off", "minimal", "low", "medium", "high"], defaultEffort: "medium" },
      { id: "fake/fake-3", title: "Fake Three", description: "fake", efforts: ["off", "minimal", "low", "medium", "high"], defaultEffort: "medium" },
    ]);
    // The page offers to send a message into a turn and plan mode for Pi.
    expect(((await client.run("chats")).data as { agents: unknown[] }).agents).toEqual([{ name: "pi", title: "OhMyGame", installed: true, default: true, steers: true, plans: true }]);
    await client.run("chat_start", { agent: "pi", model: "fake/fake-2" });
    expect(texts((await send("which model")).items).at(-1)).toBe("agent:Model: fake-2");
    expect(texts(((await client.run("chat_send", { text: "which model now", model: "fake/fake-1" })).data as Turn).items).at(-1)).toBe("agent:Model: fake-1");
    // The key came from the engine's environment, not from a file.
    expect(model.requests.map((request) => request.key)).toEqual(["Bearer test-key", "Bearer test-key"]);
    expect(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).not.toContain("test-key");
    // Its thinking level: set for the turn, reapplied across a model switch even at the same explicit level (Pi's `setModel` resets to `defaultThinkingLevel: "medium"`), and default puts back Pi's own.
    const efforts = () => model.requests.slice(-4).map((request) => [request.model, request.effort]);
    await client.run("chat_send", { text: "think hard", model: "fake/fake-2", effort: "high" });
    await send("and again");
    await client.run("chat_send", { text: "same high on another reasoning model", model: "fake/fake-3", effort: "high" });
    await client.run("chat_send", { text: "as before", effort: "default" });
    expect(efforts()).toEqual([["fake-2", "high"], ["fake-2", "high"], ["fake-3", "high"], ["fake-3", "medium"]]);

    const piRetryEvents: ChatItem[] = [];
    const retryWatch = new AbortController();
    const watchingRetries = (async () => {
      for await (const event of client.events({ signal: retryWatch.signal })) {
        if (event.type === "chat.item") {
          const item = (event.data as { item: ChatItem }).item;
          if (item.kind === "note" && item.about === "retrying") piRetryEvents.push(item);
        }
      }
    })();
    const retried = await send("retry once");
    await vi.waitFor(() => expect(piRetryEvents.some((item) => item.kind === "note" && item.text === "")).toBe(true));
    retryWatch.abort();
    await watchingRetries.catch(() => {});
    expect(piRetryEvents.some((item) => item.kind === "note" && item.text.includes("Retrying 1/2"))).toBe(true);
    expect(retried.items.filter((item) => item.kind === "note")).toEqual([]);
    expect(texts(retried.items).at(-1)).toBe("agent:You said: retry once");
    expect(readFileSync(path.join(project, ".ohmygame/chats", `${retried.chat.id}.jsonl`), "utf8")).not.toContain('"retrying"');

    const file = path.join(temp, "shot.png");
    writeFileSync(file, Buffer.from(PNG_1PX, "base64"));
    const sent = (await client.run("chat_send", { text: "look at these", images: [file, file] })).data as Turn;
    expect(texts(sent.items).at(-1)).toMatch(/^agent:You said: look at these\n\n\(2 pictures are attached, saved in the project at .+\.\) \(pictures: 2\)$/);
  });

  test("signed in to OhMyGame with no key, Pi chats on the account's models through the engine's gateway", async () => {
    const cloud = await fakeCloud();
    cloud.relay.model = model.url;
    const previous = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY };
    try {
      await engine.close();
      Object.assign(process.env, { OMG_CLOUD_URL: cloud.url, OMG_AUTH_URL: "http://auth.invalid", OMG_AUTH_KEY: "key" });
      const settings = path.join(temp, "home/pi");
      writeFileSync(path.join(settings, "models.json"), JSON.stringify({ providers: {} }));
      writeFileSync(path.join(settings, "settings.json"), "{}");
      const account = { version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } };
      writeFileSync(path.join(temp, "home/account.json"), JSON.stringify(account), { mode: 0o600 });
      await start();
      // The engine writes Pi's OhMyGame provider once it has the account's models: accurate per-model wire APIs at its gateway.
      const provider = async () => (JSON.parse(readFileSync(path.join(settings, "models.json"), "utf8")) as { providers: Record<string, any> }).providers.ohmygame;
      for (let tries = 0; !(await provider()) && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await provider()).toMatchObject({
        name: "OhMyGame",
        baseUrl: `${engine.url}/gateway/v1`,
        api: "openai-completions",
        apiKey: "$OMG_GATEWAY_KEY",
        models: [
          expect.objectContaining({ id: "gpt-5.1", api: "openai-responses", baseUrl: `${engine.url}/gateway/v1` }),
          expect.objectContaining({ id: "claude-sonnet-4-5", api: "anthropic-messages", baseUrl: `${engine.url}/gateway` }),
        ],
      });
      expect((await client.run("providers", {})).data).toMatchObject({ ohmygame: { signedIn: true, models: ["gpt-5.1", "claude-sonnet-4-5"] } });

      const { models } = (await client.run("chat_models", { agent: "pi" })).data as { models: ChatModel[] };
      // With no other key and nothing chosen, Pi starts on the first of them.
      expect(models.map((each) => [each.id, each.default ?? false])).toEqual([["ohmygame/gpt-5.1", true], ["ohmygame/claude-sonnet-4-5", false]]);
      await client.run("chat_start", { agent: "pi", model: "ohmygame/gpt-5.1" });
      expect(texts((await send("hello")).items)).toEqual(["user:hello", "agent:Hello from the relay."]);
      // Pi sent the engine's token to the gateway; the relay got the account's key via Responses API, never the token.
      const chats = cloud.relay.seen.filter((seen) => seen.path === "/responses");
      expect(chats.length).toBeGreaterThan(0);
      expect(chats.every((seen) => seen.key === "sk-relay-1" && seen.body?.model === "gpt-5.1")).toBe(true);
      expect(JSON.stringify(cloud.relay.seen)).not.toContain(engine.token);
      expect(readFileSync(path.join(settings, "models.json"), "utf8")).not.toContain(engine.token);
      // The monthly subscription quota runs out: the chat says so, preserves diagnostics.code, and where to manage the plan.
      cloud.relay.broke = true;
      const broke = await client.run("chat_send", { text: "hello again" }).catch((cause: EngineCallError) => cause.body);
      expect(broke).toMatchObject({ code: "failed", message: expect.stringContaining("Your OhMyGame subscription quota has run out. Manage your plan at https://account.ohmygame.ai/billing.") });
      cloud.relay.broke = false;

      // Signed out: the provider goes.
      await client.run("account_logout", {});
      for (let tries = 0; (await provider()) && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await provider()).toBeUndefined();
    } finally {
      for (const [name, value] of [["OMG_CLOUD_URL", previous.cloud], ["OMG_AUTH_URL", previous.auth], ["OMG_AUTH_KEY", previous.key]] as const)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      await cloud.close();
    }
  });

  test("gets the person's own instructions after OhMyGame's in its system prompt; a change starts it again", async () => {
    const system = () => JSON.stringify(model.requests.at(-1)!.messages.filter((message) => message.role === "system" || message.role === "developer"));
    await send("hello");
    expect(system()).toContain("omg");
    expect(system()).not.toContain("The person's own instructions");
    await client.run("config_set", { key: "chat.instructions", value: "Reply in haiku." }, { yes: true });
    await send("again");
    expect(system()).toContain("The person's own instructions for you:\\nReply in haiku.");
  });

  test("replies and steps stream in, a turn reports what it spent, and a new process resumes its session", async () => {
    const first = await send("hello");
    expect(texts(first.items)).toEqual(["user:hello", "agent:You said: hello"]);
    expect(usages(first.items)).toEqual([expect.objectContaining({ input: 200, cacheRead: 800, cacheWrite: 0, output: 50 })]);
    const session = sessionOf(first.chat.id);
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    // Its sessions are in the engine's folder, not the person's ~/.pi.
    expect(readdirSync(path.join(temp, "home/pi/sessions")).some((name) => name.endsWith(`_${session}.jsonl`))).toBe(true);

    expect(texts((await send("edit the notes")).items)).toEqual(["user:edit the notes", "tool:Wrote notes.txt", "agent:Wrote it.", "changes:"]);
    expect(readFileSync(path.join(project, "notes.txt"), "utf8")).toBe("hi\n");
    // Pi keeps nothing of its own in the project.
    expect(readdirSync(project).sort()).toEqual([".ohmygame", "notes.txt", "ohmygame.json"]);
    expect(usages((await send("hello")).items)).toEqual([expect.objectContaining({ input: 200, cacheRead: 800, cacheWrite: 0, output: 50 })]);

    // A new engine starts a new Pi, which picks the conversation up where it was.
    await engine.close();
    await start();
    const before = model.requests.length;
    expect(texts((await send("are you back?")).items).at(-1)).toBe("agent:You said: are you back?");
    expect(model.requests[before]!.messages.filter((message) => message.role === "user").map((message) => (typeof message.content === "string" ? message.content : message.content[0].text))).toEqual(["hello", "edit the notes", "hello", "are you back?"]);
    expect(sessionOf(first.chat.id)).toBe(session);
  });

  test("going back to a message forks Pi's session before it; a branch clones or forks it", async () => {
    const users = () => model.requests.at(-1)!.messages.filter((message) => message.role === "user").map((message) => (typeof message.content === "string" ? message.content : message.content[0].text));
    const hello = await send("hello");
    const second = (await send("second")).items[0]!;
    const session = sessionOf(hello.chat.id);
    const edited = (await client.run("chat_edit", { item: second.id, text: "changed" })).data as Turn;
    expect(texts(edited.items)).toEqual(["rewound:", "user:changed", "agent:You said: changed"]);
    expect(users()).toEqual(["hello", "changed"]);
    expect(sessionOf(hello.chat.id)).not.toBe(session);
    // After the first turn: a fork before the next message; after the last: a clone.
    const first = (await client.run("chat_branch", { item: "2" })).data as { chat: ChatSummary };
    await client.run("chat_send", { text: "from the first", chat: first.chat.id });
    expect(users()).toEqual(["hello", "from the first"]);
    const last = (await client.run("chat_branch", { chat: hello.chat.id })).data as { chat: ChatSummary };
    await client.run("chat_send", { text: "from the last", chat: last.chat.id });
    expect(users()).toEqual(["hello", "changed", "from the last"]);
    await client.run("chat_send", { text: "and on", chat: hello.chat.id });
    expect(users()).toEqual(["hello", "changed", "and on"]);
    // Missing source session file for a branched chat falls back cleanly to a fresh session with conversation handoff.
    const orphaned = (await client.run("chat_branch", { chat: hello.chat.id })).data as { chat: ChatSummary };
    rmSync(path.join(piFolder(path.join(temp, "home")), "sessions"), { recursive: true, force: true });
    await client.run("chat_send", { text: "recovered branch", chat: orphaned.chat.id });
    expect(users().at(-1)).toContain("recovered branch");
    expect(users().at(-1)).toContain("previous agent session could not be resumed");
    expect(users().at(-1)).toContain("changed");
  });

  test("a message sent now goes into the turn running, which carries on", async () => {
    const turn = await client.call("chat_send", { text: "work slowly", mode: "accept-edits" }, { wait: 0 });
    const { id } = ((await client.run("chats")).data as { chats: ChatSummary[] }).chats[0]!;
    // `sleep` isn't OhMyGame's, so Pi's extension asks first; then it runs for two seconds.
    let question: ChatItem | undefined;
    for (let tries = 0; tries < 500 && !question; tries++) {
      question = ((await client.run("chat_show")).data as { items: ChatItem[] }).items.find((item) => item.kind === "confirm");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await client.run("chat_answer", { question: question!.id, answer: "yes" });
    const later = client.call("chat_send", { text: "also do this", chat: id }, { wait: 0 });
    const queued = await later;
    expect("job" in queued).toBe(true);
    for (let tries = 0; tries < 500 && !((await client.run("chat_show")).data as { chat: ChatSummary }).chat.queued; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    const now = await client.run("chat_send_now", { id: "q1" });
    expect(now.data).toMatchObject({ steered: true });
    expect(now.text).toBe("Sent q1 into the turn: the agent reads it after its current step.");
    // Both sends end with the one turn.
    const [a, b] = await Promise.all([client.job((turn as { job: JobState }).job.id, 15_000), client.job((queued as { job: JobState }).job.id, 15_000)]);
    const items = "result" in a ? (a.result.data as Turn).items : [];
    expect(texts(items)).toEqual(["user:work slowly", "tool:Ran sleep 2", "confirm:Run sleep 2", "user:also do this", "agent:You said: also do this"]);
    expect("result" in b && texts((b.result.data as Turn).items)).toEqual(texts(items));
    // The model got it after the tool's result.
    expect(model.requests.at(-1)!.messages.slice(-3).map((message) => message.role)).toEqual(["assistant", "tool", "user"]);
  });

  test("stopping aborts the turn; a refusal from the model is told in the chat", async () => {
    const response = await client.call("chat_send", { text: "slow please" }, { wait: 0 });
    expect("job" in response).toBe(true);
    // Stopped once the reply has begun, however busy the machine is (before the job has made the chat, there is none).
    for (let tries = 0; tries < 1000; tries++) {
      const { items } = ((await client.run("chat_show").catch(() => undefined))?.data ?? { items: [] }) as { items: ChatItem[] };
      if (items.some((item) => item.kind === "agent" && item.text)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await client.run("chat_stop");
    const done = await client.job((response as { job: JobState }).job.id, 10_000);
    expect("result" in done && withoutUsage(done.result.text)).toMatch(/^OhMyGame: 1\n.*\n {2}— Stopped\.$/s);

    const refused = await client.run("chat_send", { text: "fail please" }).catch((cause: EngineCallError) => cause.body);
    expect(refused).toMatchObject({ code: "failed", message: expect.stringContaining("The fake model refused.") });
    expect(texts((await send("hello again")).items)).toEqual(["user:hello again", "agent:You said: hello again"]);
  });

  test("lists its prompt templates and Skills as / commands, and runs them", async () => {
    mkdirSync(path.join(temp, "home/pi/prompts"), { recursive: true });
    writeFileSync(path.join(temp, "home/pi/prompts/greet.md"), "---\ndescription: Greets someone\n---\nSay hello to $1 politely.\n");
    mkdirSync(path.join(project, ".agents/skills/wave"), { recursive: true });
    writeFileSync(path.join(project, ".agents/skills/wave/SKILL.md"), "---\nname: wave\ndescription: Waves back\n---\nWave back.\n");
    const { commands } = (await client.run("chat_commands", { agent: "pi" })).data as { commands: { name: string }[] };
    // With the person's own Skills (~/.agents/skills) too, which this computer may have.
    // OhMyGame's own Skill comes with it, with no setup step.
    expect(commands).toEqual(expect.arrayContaining([expect.objectContaining({ name: "compact" }), { name: "greet", description: "Greets someone" }, { name: "skill:wave", description: "Waves back" }, expect.objectContaining({ name: "skill:ohmygame" })]));
    expect(commands.filter((command) => ["mcp", "llama"].includes(command.name))).toEqual([]);
    // Pi expands them before the model sees the message.
    expect(texts((await send("/greet Ada")).items).at(-1)).toBe("agent:You said: Say hello to Ada politely.");
    await send("/skill:wave");
    expect(JSON.stringify(model.requests.at(-1)!.messages.at(-1))).toContain("Wave back.");
    // Plan mode on Pi produces a plan item and leaves workspace files unchanged.
    const planned = (await client.run("chat_send", { text: "plan the boss", plan: true })).data as Turn;
    expect(planned.items.find((item) => item.kind === "plan")).toMatchObject({ kind: "plan", text: expect.stringContaining("plan the boss") });
    // Plan mode on Pi keeps leading slash commands at offset 0 so Skills and custom commands still expand.
    const plannedSkill = (await client.run("chat_send", { text: "/skill:wave", plan: true })).data as Turn;
    expect(JSON.stringify(model.requests.at(-1)!.messages.at(-1))).toContain("Wave back.");
    expect(plannedSkill.items.find((item) => item.kind === "plan")).toBeDefined();
  });

  test("plan mode keeps earlier steps but drops partial text from a retried stream", async () => {
    const result = (await client.run("chat_send", { text: "retry a partial plan", plan: true })).data as Turn;
    expect(model.requests).toHaveLength(3);
    expect(result.items.filter((item) => item.kind === "plan")).toEqual([expect.objectContaining({ text: "First step. Last step." })]);
  });

  test("its extension asks about commands and edits outside the project; always lasts the chat", async () => {
    mkdirSync(path.join(project, "build"));
    await client.run("chat_start", { agent: "pi", mode: "accept-edits" });
    const asked = await sendAndAsk("run the cleanup");
    expect(asked.question).toMatchObject({ title: "Run rm -rf build", always: true, step: { action: "command", target: "rm -rf build" } });
    await client.run("chat_answer", { question: asked.question.id, answer: "always" });
    expect(await asked.finish()).toBe("  · Ran rm -rf build\n  ? [3] Run rm -rf build: always\nOhMyGame: Tool said: (no output)");
    expect(existsSync(path.join(project, "build"))).toBe(false);
    // The same command again goes ahead without asking.
    const again = await send("run it again");
    expect(again.items.filter((item) => item.kind === "confirm")).toEqual([]);

    const outside = await sendAndAsk("write outside");
    expect(outside.question).toMatchObject({ title: "Write ../outside.txt", step: { action: "write", target: "../outside.txt" } });
    await client.run("chat_answer", { question: outside.question.id, answer: "no" });
    expect(await outside.finish()).toContain("Tool said: The person said no.");
    expect(existsSync(path.join(temp, "outside.txt"))).toBe(false);
    // The extension is in Pi's folder, as OhMyGame wrote it.
    expect(readFileSync(path.join(temp, "home/pi/ohmygame-confirm.mjs"), "utf8")).toMatch(/^\/\/ Written by OhMyGame.*\nexport default function confirmExtension\(pi\)/s);

    // Its `ask_questions` extension tool turns both multiple-choice and free-text (no `options`) questions into a card.
    const askedQuestions = await sendAndAsk("ask choices", "questions");
    expect(askedQuestions.question).toMatchObject({
      kind: "questions",
      questions: [
        { id: "0", header: "Style", question: "Which style?", other: true, options: [{ label: "Pixel art" }, { label: "Hand-drawn" }] },
        { id: "1", question: "Hero name?", other: true, options: [] },
      ],
    });
    await client.run("chat_answer", { question: askedQuestions.question.id, answers: { "0": ["Pixel art"], "1": ["Ada"] } });
    const answered = await askedQuestions.finish();
    expect(answered).toContain('Asked: {"Which style?":"Pixel art","Hero name?":"Ada"}');
    expect(answered).not.toContain("ask_questions");

    const skippedQuestions = await sendAndAsk("ask choices again", "questions");
    await client.run("chat_answer", { question: skippedQuestions.question.id, skip: true });
    expect(await skippedQuestions.finish()).toContain("Asked: The person skipped these questions.");
  });

  test("gets the person's MCP servers in its own folder's mcp.json, values as variables, and connects to them", async () => {
    const home = path.join(temp, "home");
    // omg's own MCP server stands in for one the person added; where the engine is goes as a kept value.
    mcpServers(home).save([{ name: "tools", enabled: true, command: omg, args: ["mcp"], env: ["OMG_HOME"], headers: [] }], { tools: { env: { OMG_HOME: home } } });
    expect(texts((await send("hello")).items).at(-1)).toMatch(/^agent:/);
    const file = path.join(piFolder(home), "mcp.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: { tools: { type: "stdio", command: omg, args: ["mcp"], env: { OMG_HOME: "${OMG_MCP_0_E0}" } } } });
    // Pi itself reads it and reaches the server, the value coming from its environment.
    const [program, ...first] = piCommand()!;
    // Not spawnSync: the engine answering the server runs in this process.
    const listed = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) =>
      execFile(program!, [...first, "mcp", "list"], { cwd: project, env: { ...process.env, PI_CODING_AGENT_DIR: piFolder(home), OMG_MCP_0_E0: home }, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) =>
        resolve({ status: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      ),
    );
    expect(listed.status, listed.stdout + listed.stderr).toBe(0);
    expect(listed.stdout).toMatch(/tools/);
    expect(listed.stdout).toMatch(/project_files/);
    // None on: no file.
    mcpServers(home).save([], {});
    await send("again");
    expect(existsSync(file)).toBe(false);
  }, 90_000);

  test("a provider added by its address gives Pi the models it lists; removing it takes them away", async () => {
    const added = await client.run("provider_add", { name: "Fake Co", url: model.url, key: "fakeco-key" });
    expect(added.text).toBe("Added Fake Co (fake-co): 2 models, listed-1, listed-2\nUse it: chats with Pi offer fake-co/listed-1");
    expect(model.requests.at(-1)?.key).toBe("Bearer fakeco-key");
    const ids = async () => ((await client.run("chat_models", { agent: "pi" })).data as { models: ChatModel[] }).models.map((each) => each.id);
    expect(await ids()).toEqual(expect.arrayContaining(["fake/fake-1", "fake-co/listed-1", "fake-co/listed-2"]));
    await client.run("chat_start", { agent: "pi", model: "fake-co/listed-2" });
    expect(texts((await send("which model")).items).at(-1)).toBe("agent:Model: listed-2");
    expect(model.requests.at(-1)?.key).toBe("Bearer fakeco-key");
    // Pi's models file names the key's variable; the tests' own provider in it stays.
    const file = readFileSync(path.join(temp, "home/pi/models.json"), "utf8");
    expect(JSON.parse(file).providers).toMatchObject({
      fake: { baseUrl: model.url },
      "fake-co": {
        baseUrl: model.url,
        api: "openai-completions",
        apiKey: "$OMG_PROVIDER_KEY_FAKE_CO",
        models: [
          { id: "listed-1", compat: { supportsDeveloperRole: false } },
          { id: "listed-2", compat: { supportsDeveloperRole: false } },
        ],
      },
    });
    expect(file).not.toContain("fakeco-key");

    // Per-model capability overrides sync into Pi's models.json and surface in chat_models (efforts + display title).
    await client.run("provider_model", {
      provider: "fake-co",
      model: "listed-2",
      name: "Listed Pro",
      reasoning: true,
      thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
      thinkingFormat: "deepseek",
      vision: true,
      contextWindow: 200_000,
      maxTokens: 32_768,
    });
    const piAfterConfig = JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["fake-co"].models;
    expect(piAfterConfig).toEqual([
      { id: "listed-1", compat: { supportsDeveloperRole: false } },
      {
        id: "listed-2",
        name: "Listed Pro",
        reasoning: true,
        thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
        input: ["text", "image"],
        contextWindow: 200_000,
        maxTokens: 32_768,
        compat: { supportsDeveloperRole: false, thinkingFormat: "deepseek" },
      },
    ]);
    const listedAfter = ((await client.run("chat_models", { agent: "pi" })).data as { models: ChatModel[] }).models;
    expect(listedAfter.find((each) => each.id === "fake-co/listed-2")).toMatchObject({
      title: "Listed Pro",
      efforts: ["off", "low", "medium", "high", "xhigh"],
    });

    // Adding a known model family infers sensible defaults without touching existing models; reset keeps it bare across later updates.
    await client.run("provider_update", { provider: "fake-co", models: ["listed-1", "listed-2", "claude-opus-4-6"] });
    const piAfterUpdate = JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["fake-co"].models;
    expect(piAfterUpdate.find((each: { id: string }) => each.id === "listed-2")).toMatchObject({ name: "Listed Pro", reasoning: true, contextWindow: 200_000 });
    expect(piAfterUpdate.find((each: { id: string }) => each.id === "claude-opus-4-6")).toEqual({
      id: "claude-opus-4-6",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 32_768,
      compat: { supportsDeveloperRole: false },
    });
    await client.run("provider_model", { provider: "fake-co", model: "claude-opus-4-6", reset: true });
    await client.run("provider_update", { provider: "fake-co", name: "Fake Co Renamed" });
    const piAfterReset = JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["fake-co"].models;
    expect(piAfterReset.find((each: { id: string }) => each.id === "claude-opus-4-6")).toEqual({ id: "claude-opus-4-6", compat: { supportsDeveloperRole: false } });

    // Rich `/models` metadata (including explicit false / text-only overrides on known names) is discovered automatically.
    const metaServer = http.createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          data: [
            {
              id: "relay-reasoner",
              context_length: 262_144,
              top_provider: { max_completion_tokens: 32_768 },
              architecture: { input_modalities: ["text", "image"] },
              supported_parameters: ["reasoning", "temperature"],
            },
            {
              id: "gpt-5-text-only",
              reasoning: false,
              architecture: { input_modalities: ["text"] },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => metaServer.listen(0, "127.0.0.1", resolve));
    const metaPort = (metaServer.address() as { port: number }).port;
    try {
      const metaUrl = `http://127.0.0.1:${metaPort}/v1`;
      const fetched = (await client.run("provider_fetch_models", { url: metaUrl })).data as { models: string[]; modelConfigs?: Record<string, unknown> };
      expect(fetched).toEqual({
        models: ["relay-reasoner", "gpt-5-text-only"],
        modelConfigs: {
          "relay-reasoner": { reasoning: true, vision: true, contextWindow: 262_144, maxTokens: 32_768 },
          "gpt-5-text-only": { reasoning: false, vision: false },
        },
      });
      await client.run("provider_add", { name: "Meta Relay", url: metaUrl });
      expect(JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["meta-relay"].models).toEqual([
        { id: "relay-reasoner", reasoning: true, input: ["text", "image"], contextWindow: 262_144, maxTokens: 32_768, compat: { supportsDeveloperRole: false } },
        { id: "gpt-5-text-only", reasoning: false, input: ["text"], contextWindow: 400_000, maxTokens: 65_536, compat: { supportsDeveloperRole: false } },
      ]);
      // Google wire API maps `max` to "xhigh" because Google's SDK enum stops at XHIGH, and omits openai-completions compat.
      await client.run("provider_update", { provider: "meta-relay", api: "google-generative-ai" });
      await client.run("provider_model", { provider: "meta-relay", model: "relay-reasoner", thinkingLevels: ["low", "high", "max"] });
      const googleModel = JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["meta-relay"].models[0];
      expect(googleModel.compat).toBeUndefined();
      expect(googleModel.thinkingLevelMap).toEqual({
        off: null,
        minimal: null,
        medium: null,
        max: "xhigh",
      });
      await client.run("provider_remove", { provider: "meta-relay" });
    } finally {
      await new Promise<void>((resolve) => metaServer.close(() => resolve()));
    }

    await client.run("provider_remove", { provider: "fake-co" });
    expect(await ids()).not.toContain("fake-co/listed-1");
    expect(JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers).toEqual({ fake: expect.anything() });

    // Built-in language providers accept extra models (e.g. newly released IDs) enriched from models.dev into Pi's models.json.
    const catalogServer = http.createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          openai: {
            models: {
              "gpt-6.3-astra": {
                name: "GPT-6.3 Astra",
                reasoning: true,
                modalities: { input: ["text", "image"] },
                limit: { context: 1_050_000, output: 128_000 },
              },
              "nova-canvas-9": {
                name: "Nova Canvas 9",
                modalities: { input: ["text"], output: ["image"] },
              },
            },
          },
        }),
      );
    });
    await new Promise<void>((resolve) => catalogServer.listen(0, "127.0.0.1", resolve));
    const catalogPort = (catalogServer.address() as { port: number }).port;
    const prevCatalogUrl = process.env.OMG_MODELS_DEV_URL;
    process.env.OMG_MODELS_DEV_URL = `http://127.0.0.1:${catalogPort}/api.json`;
    try {
      await client.run("provider_update", { provider: "openai", models: ["gpt-6.3-astra"] });
      const piWithExtra = JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers;
      expect(piWithExtra.openai).toEqual({
        models: [
          {
            id: "gpt-6.3-astra",
            api: "openai-responses",
            name: "GPT-6.3 Astra",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 1_050_000,
            maxTokens: 128_000,
          },
        ],
      });
      // Built-in extra models alone do not count as a configured Pi key.
      const isolatedHome = path.join(temp, "extra-only-home");
      mkdirSync(path.join(isolatedHome, "pi"), { recursive: true });
      writeFileSync(path.join(isolatedHome, "pi", "models.json"), JSON.stringify({ providers: { openai: piWithExtra.openai } }));
      expect(piHasKey(isolatedHome)).toBe(false);

      // Extra models on built-in providers can be edited with provider_model; openai-responses refuses thinkingFormat.
      expect(
        await client.run("provider_model", { provider: "openai", model: "gpt-6.3-astra", thinkingFormat: "deepseek" }).catch((cause: EngineCallError) => cause.body),
      ).toMatchObject({ code: "invalid_input" });
      await client.run("provider_model", { provider: "openai", model: "gpt-6.3-astra", maxTokens: 64_000 });
      expect(JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers.openai.models[0]).toMatchObject({
        id: "gpt-6.3-astra",
        maxTokens: 64_000,
      });

      // Custom providers also enrich newly added models from models.dev (including output_modalities -> image usage) and support per-model protocol / Base URL overrides in Pi.
      await client.run("provider_add", { name: "Astra Proxy", url: model.url, models: ["gpt-6.3-astra", "nova-canvas-9"] });
      expect(JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["astra-proxy"].models).toEqual([
        {
          id: "gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 1_050_000,
          maxTokens: 128_000,
          compat: { supportsDeveloperRole: false },
        },
      ]);
      // Overriding a model to `anthropic-messages` on an OpenAI `/v1` relay strips `/v1` for Pi's Anthropic SDK; an explicit `baseUrl` wins.
      await client.run("provider_model", { provider: "astra-proxy", model: "gpt-6.3-astra", api: "anthropic-messages" });
      expect(JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["astra-proxy"].models[0]).toMatchObject({
        id: "gpt-6.3-astra",
        api: "anthropic-messages",
        baseUrl: model.url.replace(/\/v1$/, ""),
      });
      await client.run("provider_model", { provider: "astra-proxy", model: "gpt-6.3-astra", baseUrl: "https://alt.relay.invalid/anthropic" });
      expect(JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers["astra-proxy"].models[0]).toMatchObject({
        id: "gpt-6.3-astra",
        api: "anthropic-messages",
        baseUrl: "https://alt.relay.invalid/anthropic",
      });
      await client.run("provider_remove", { provider: "astra-proxy" });

      // Clearing extra models removes the built-in entry from Pi's models.json.
      await client.run("provider_update", { provider: "openai", models: [] });
      expect(JSON.parse(readFileSync(path.join(temp, "home/pi/models.json"), "utf8")).providers.openai).toBeUndefined();
    } finally {
      if (prevCatalogUrl === undefined) delete process.env.OMG_MODELS_DEV_URL;
      else process.env.OMG_MODELS_DEV_URL = prevCatalogUrl;
      await new Promise<void>((resolve) => catalogServer.close(() => resolve()));
    }
  });

  test("spending from a chat waits for the person there", async () => {
    await client.run("chat_start", { agent: "pi", mode: "accept-edits" });
    const yes = await sendAndAsk("spend some money");
    expect(yes.question).toMatchObject({ title: "Spend credits: omg test slow", always: true });
    await client.run("chat_answer", { question: yes.question.id, answer: "yes" });
    expect(await yes.finish()).toMatch(/OhMyGame: omg said: Done after 10 ms$/);
  });

  test("answers a single-shot prompt; without a key the chat and the doctor point to Settings, and a key given there is used at once; without Pi the chat says how to fix it", async () => {
    const answer = await piDriver().answer!({ prompt: "one-shot answer", cwd: path.join(temp, "answers"), env: { OMG_HOME: path.join(temp, "home") }, signal: AbortSignal.timeout(30_000) });
    expect(answer.trim()).toBe("You said: one-shot answer");

    // Without a key for any model it says where to add one, not Pi's own /login.
    await engine.close();
    rmSync(path.join(temp, "home/pi"), { recursive: true });
    await start();
    expect(await client.run("chat_send", { text: "hi" }).catch((cause: EngineCallError) => cause.body)).toMatchObject({ code: "failed", message: "Pi has no model to use yet: sign in to OhMyGame to use its models (omg account login), or add a key for a language model provider in Settings → Providers (omg provider key), then send the message again." });
    const agentsCheck = async () => ((await client.run("doctor")).data as { checks: { name: string; status: string; code?: string }[] }).checks.find((check) => check.name === "Agents");
    expect(await agentsCheck()).toMatchObject({ status: "fail", code: "agents.noKey" });

    // A key given as DeepSeek's (sent to the fake model here) reaches the Pi that is waiting in this chat: it starts over.
    writeFileSync(path.join(temp, "home/pi/models.json"), JSON.stringify({ providers: { deepseek: { baseUrl: model.url } } }));
    expect((await client.run("provider_key", { provider: "deepseek", value: "deepseek-key" })).text).toMatch(/^Set DeepSeek's key \(kept in /);
    expect(((await client.run("providers")).data as { providers: { id: string; set: boolean }[] }).providers.find((provider) => provider.id === "deepseek")).toMatchObject({ set: true });
    expect(await agentsCheck()).toMatchObject({ status: "ok" });
    model.requests.length = 0;
    expect(texts(((await client.run("chat_send", { text: "hello again" })).data as Turn).items).at(-1)).toBe("agent:You said: hello again");
    expect(model.requests.map((request) => request.key)).toEqual(["Bearer deepseek-key"]);
    for (const file of readdirSync(path.join(temp, "home/pi"))) if (file.endsWith(".json")) expect(readFileSync(path.join(temp, "home/pi", file), "utf8")).not.toContain("deepseek-key");
    // Other providers get Pi's own identity; OpenRouter credits OhMyGame in answers and chats, under the person's own headers.
    expect(model.requests.at(-1)?.headers?.["x-openrouter-title"]).toBeUndefined();
    const settings = path.join(temp, "home/pi");
    writeFileSync(path.join(settings, "models.json"), JSON.stringify({ providers: { openrouter: { baseUrl: model.url, apiKey: "$FAKE_MODEL_KEY", headers: { "X-OpenRouter-Categories": "mine" } } } }));
    writeFileSync(path.join(settings, "settings.json"), JSON.stringify({ defaultProvider: "openrouter", defaultModel: "openai/gpt-4o-mini" }));
    const attribution = { "http-referer": "https://ohmygame.ai/", "x-openrouter-title": "OhMyGame", "x-openrouter-categories": "mine" };
    await piDriver().answer!({ prompt: "credited", cwd: path.join(temp, "answers"), env: { OMG_HOME: path.join(temp, "home") }, signal: AbortSignal.timeout(30_000) });
    expect(model.requests.at(-1)).toMatchObject({ model: "openai/gpt-4o-mini", headers: attribution });
    model.requests.length = 0;
    await client.run("chat_start", { agent: "pi", model: "openrouter/openai/gpt-4o-mini" });
    await send("credited too");
    expect(model.requests.at(-1)).toMatchObject({ model: "openai/gpt-4o-mini", headers: attribution });

    await engine.close();
    await start({ pi: piDriver({ command: [path.join(temp, "no-pi")] }) });
    const failed = await client.run("chat_send", { text: "hi" }).catch((cause: EngineCallError) => cause.body);
    expect(failed).toMatchObject({ code: "failed", message: expect.stringMatching(/^Could not run Pi \(.*no-pi\): .*Set OMG_PI/) });
  });
});

// An agent a plugin declares with driver "acp" (M38 task 1), against test/fixtures/fake-acp.ts.
describe("ACP agent", () => {
  const SPEC = { id: "fake", title: "Fake ACP", driver: "acp" as const, command: "fake-acp", args: [path.join(root, "test/fixtures/fake-acp.ts")], install: { command: "npm install -g fake-acp", url: "https://example.com/fake", signIn: "fake-acp --login" } };
  let log: string;

  async function start(drivers: Record<string, AgentDriver> = { fake: acpDriver(SPEC, { program: process.execPath }) }) {
    engine = await startEngine({ home: path.join(temp, "home"), testEntries: true, modules: [projectModule(), providersModule(), chatModule({ drivers }), skillsModule()] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
  }
  /** The requests the agent got, by method. */
  const requests = (method: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; params: Record<string, any> }) : []).filter((each) => each.method === method);

  beforeEach(async () => {
    temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-chat-acp-")));
    project = path.join(temp, "game");
    mkdirSync(project);
    writeFileSync(path.join(project, "ohmygame.json"), "{}\n");
    log = path.join(temp, "acp.log");
    process.env.FAKE_ACP_LOG = log;
    process.env.FAKE_ACP_STATE = path.join(temp, "sessions");
    await start();
  });

  afterEach(async () => {
    await engine.close();
    delete process.env.FAKE_ACP_SIGNED_OUT;
    delete process.env.FAKE_ACP_REQUIRE_MODEL_SET;
    delete process.env.FAKE_ACP_STALE_RESUME;
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  });
  afterAll(() => {
    delete process.env.FAKE_ACP_LOG;
    delete process.env.FAKE_ACP_STATE;
  });

  test("lists its models, levels and / commands from a session it then deletes; switches model and level mid-chat", async () => {
    const { models } = (await client.run("chat_models", { agent: "fake" })).data as { models: ChatModel[] };
    expect(models).toEqual([
      { id: "fake-fast", title: "Fake Fast", description: "Quick", default: true, efforts: ["low", "high"], defaultEffort: "low" },
      { id: "fake-smart", title: "Fake Smart", efforts: ["low", "high"], defaultEffort: "low" },
    ]);
    expect(((await client.run("chat_commands", { agent: "fake" })).data as { commands: unknown[] }).commands).toEqual(
      expect.arrayContaining([{ name: "init", description: "Make AGENTS.md" }, { name: "review", description: "Review the changes", argument: "what to review" }]),
    );
    // Asking made sessions with no servers, and deleted them.
    expect(requests("session/new").every((each) => each.params.mcpServers.length === 0)).toBe(true);
    expect(requests("session/delete").length).toBe(requests("session/new").length);

    await client.run("chat_start", { agent: "fake", model: "fake-smart" });
    expect(texts((await send("which model")).items).at(-1)).toBe("agent:Model: fake-smart");
    expect(texts(((await client.run("chat_send", { text: "which model now", model: "fake-fast" })).data as Turn).items).at(-1)).toBe("agent:Model: fake-fast");
    expect(texts(((await client.run("chat_send", { text: "what effort", effort: "high" })).data as Turn).items).at(-1)).toBe("agent:Effort: high");
    // Resetting effort back to "default" restores the session's original default thought_level ("low").
    expect(texts(((await client.run("chat_send", { text: "what effort", effort: "default" })).data as Turn).items).at(-1)).toBe("agent:Effort: low");
    expect(texts((await send("/review the art")).items).at(-1)).toBe("agent:You said: /review the art");
  });

  test("only confirms an unchanged default model reactively when the server rejects the first prompt for lacking one", async () => {
    // Compliant ACP servers get zero set_config_option RPCs when the model is unchanged.
    await client.run("chat_start", { agent: "fake" });
    expect(texts((await send("which model")).items).at(-1)).toBe("agent:Model: fake-fast");
    expect(requests("session/set_config_option")).toEqual([]);
    // Slash commands reuse the live ACP session without spawning another subprocess.
    const sessionsBefore = requests("session/new").length;
    expect(((await client.run("chat_commands", { agent: "fake" })).data as { commands: unknown[] }).commands).toEqual(
      expect.arrayContaining([{ name: "init", description: "Make AGENTS.md" }, { name: "review", description: "Review the changes", argument: "what to review" }]),
    );
    expect(requests("session/new").length).toBe(sessionsBefore);

    // Servers that require set_config_option before prompting (e.g. agy 1.5.28) recover transparently once per process.
    process.env.FAKE_ACP_REQUIRE_MODEL_SET = "1";
    await client.run("chat_models", { agent: "fake" });
    expect(requests("session/set_config_option")).toEqual([]);

    const second = (await client.run("chat_start", { agent: "fake" })).data as ChatSummary;
    expect(texts((await send("which model", { chat: second.id })).items).at(-1)).toBe("agent:Model: fake-fast");
    expect(requests("session/set_config_option")).toEqual([{ method: "session/set_config_option", params: { sessionId: expect.any(String), configId: "model", value: "fake-fast" } }]);
    expect(texts((await send("which model again", { chat: second.id })).items).at(-1)).toBe("agent:Model: fake-fast");
    expect(requests("session/set_config_option").length).toBe(1);

    const third = (await client.run("chat_start", { agent: "fake", model: "fake-fast" })).data as ChatSummary;
    expect(texts((await send("which model", { chat: third.id })).items).at(-1)).toBe("agent:Model: fake-fast");
    expect(requests("session/set_config_option").length).toBe(2);
    const sessionId = requests("session/set_config_option").at(-1)!.params.sessionId;

    await engine.close();
    await start();
    expect(texts((await send("which model", { chat: third.id })).items).at(-1)).toBe("agent:Model: fake-fast");
    expect(requests("session/resume")).toEqual([{ method: "session/resume", params: expect.objectContaining({ sessionId }) }]);
    const modelRequests = requests("session/set_config_option");
    expect(modelRequests).toHaveLength(3);
    expect(modelRequests.at(-1)?.params).toEqual({ sessionId, configId: "model", value: "fake-fast" });
    expect(texts((await send("which model again", { chat: third.id })).items).at(-1)).toBe("agent:Model: fake-fast");
    expect(requests("session/set_config_option").length).toBe(3);
  });

  test("Antigravity recovers a resumed session whose unchanged valid model is rejected with a plain-text warning (#2132)", async () => {
    const AGY = { ...SPEC, id: "antigravity", title: "Antigravity" };
    const drivers = () => ({ antigravity: acpDriver(AGY, { program: process.execPath }) });
    await engine.close();
    await start(drivers());
    const chat = (await client.run("chat_start", { agent: "antigravity", model: "fake-fast" })).data as ChatSummary;
    expect(texts((await send("before", { chat: chat.id })).items).at(-1)).toBe("agent:You said: before");
    const session = sessionOf(chat.id)!;
    expect(session).toBeTruthy();

    // The resumed session reports the valid current model but answers the first prompt with agy's retired-model
    // warning and end_turn; confirming the model once retries and recovers without showing the warning.
    process.env.FAKE_ACP_STALE_RESUME = "once";
    await engine.close();
    await start(drivers());
    const configsBefore = requests("session/set_config_option").length;
    const promptsBefore = requests("session/prompt").length;
    const recovered = await send("after", { chat: chat.id });
    expect(requests("session/resume").at(-1)!.params.sessionId).toBe(session);
    expect(requests("session/set_config_option").slice(configsBefore)).toEqual([
      { method: "session/set_config_option", params: { sessionId: session, configId: "model", value: "fake-fast" } },
    ]);
    expect(requests("session/prompt").slice(promptsBefore).map((each) => each.params.sessionId)).toEqual([session, session]);
    expect(texts(recovered.items)).toEqual(["user:after", "agent:You said: after"]);
    expect(sessionOf(chat.id)).toBe(session);

    // A persistently stale resumed session falls back to a fresh one with the chat's handoff and updated session id.
    process.env.FAKE_ACP_STALE_RESUME = "always";
    await engine.close();
    await start(drivers());
    // A normal reply quoting the diagnostic must stream through without replay.
    const beforeQuote = requests("session/prompt").length;
    const quoted = await send("quote warning", { chat: chat.id });
    expect(texts(quoted.items).at(-1)).toContain("MODEL_PLACEHOLDER_M532: model not found is the warning you asked about.");
    expect(requests("session/prompt")).toHaveLength(beforeQuote + 1);
    // Once the executor has replied, even a verbatim diagnostic is ordinary content.
    const verbatim = await send("repeat exactly", { chat: chat.id });
    expect(texts(verbatim.items).at(-1)).toMatch(/MODEL_PLACEHOLDER_M532: model not found$/);
    expect(requests("session/prompt")).toHaveLength(beforeQuote + 2);
    expect(sessionOf(chat.id)).toBe(session);

    await engine.close();
    await start(drivers());
    const beforeTool = requests("session/prompt").length;
    const worked = await send("tool then warning", { chat: chat.id });
    expect(texts(worked.items).at(-1)).toMatch(/MODEL_PLACEHOLDER_M532: model not found$/);
    expect(requests("session/prompt")).toHaveLength(beforeTool + 1);
    expect(sessionOf(chat.id)).toBe(session);

    await engine.close();
    await start(drivers());
    const beforeFallback = requests("session/prompt").length;
    const freshBefore = requests("session/new").length;
    const fallback = await send("again", { chat: chat.id });
    expect(requests("session/resume").at(-1)!.params.sessionId).toBe(session);
    expect(requests("session/new").length).toBe(freshBefore + 1);
    const freshPrompt = requests("session/prompt").at(-1)!;
    expect(requests("session/prompt").slice(beforeFallback).map((each) => each.params.sessionId)).toEqual([session, session, freshPrompt.params.sessionId]);
    expect(freshPrompt.params.prompt[0].text).toContain("The previous agent session could not be resumed");
    expect(freshPrompt.params.prompt[0].text).toContain("Person: before");
    expect(freshPrompt.params.sessionId).not.toBe(session);
    expect(sessionOf(chat.id)).toBe(freshPrompt.params.sessionId);
    expect(texts(fallback.items)).toEqual(["user:again", `agent:You said: ${freshPrompt.params.prompt[0].text}`]);
    const fallbackCommands = (await client.run("chat_commands", { chat: chat.id })).data as { commands: { name: string }[] };
    expect(fallbackCommands.commands.map((each) => each.name)).toEqual(["init", "review"]);

    // A prior "model not specified" error already forced the binding in this process.
    process.env.FAKE_ACP_REQUIRE_MODEL_SET = "1";
    await engine.close();
    await start(drivers());
    const previous = freshPrompt.params.sessionId;
    const beforeBinding = requests("session/set_config_option").length;
    const beforeRetry = requests("session/prompt").length;
    await send("both errors", { chat: chat.id });
    expect(requests("session/set_config_option").slice(beforeBinding).filter((each) => each.params.sessionId === previous)).toHaveLength(1);
    expect(requests("session/prompt").slice(beforeRetry).filter((each) => each.params.sessionId === previous)).toHaveLength(2);
    expect(sessionOf(chat.id)).not.toBe(previous);
  });

  test("OMG_WAIT stays under ACP client MCP timeouts so job_wait can hand off (#2257)", async () => {
    const waitOf = (params: Record<string, any>) => (params.mcpServers as { env: { name: string; value: string }[] }[])[0]!.env.find((entry) => entry.name === "OMG_WAIT")?.value;

    await client.run("chat_start", { agent: "fake" });
    await send("told?");
    // Antigravity CLI times out MCP tools at 180s and ACP cannot raise that, so the default stays under it.
    expect(waitOf(requests("session/new").at(-1)!.params)).toBe("150");

    await engine.close();
    await start({ fake: acpDriver({ ...SPEC, mcpWaitSeconds: 90 }, { program: process.execPath }) });
    await client.run("chat_start", { agent: "fake" });
    await send("told?");
    expect(waitOf(requests("session/new").at(-1)!.params)).toBe("90");
  });

  test("replies and tool calls stream in; the first message tells it OhMyGame's ways and servers; a new process resumes its session", async () => {
    await client.run("chat_start", { agent: "fake" });
    const first = await send("told?");
    expect(texts(first.items)).toEqual(["user:told?", "agent:Told."]);
    const opened = requests("session/new").at(-1)!.params;
    expect(opened.cwd).toBe(project);
    expect(opened.mcpServers[0]).toMatchObject({ name: "ohmygame", command: omg, args: ["mcp"], env: expect.arrayContaining([{ name: "OMG_CHAT", value: first.chat.id }, { name: "OMG_WAIT", value: "150" }]) });
    // ACP agents also use the ohmygame MCP server, so plugin instructions expose MCP tool names rather than `omg` CLI syntax.
    writeFileSync(path.join(temp, "home", "plugins.json"), JSON.stringify({ plugins: { test: {} } }));
    writeFileSync(path.join(project, "ohmygame.json"), JSON.stringify({ plugins: ["test"] }));
    const acpInstructions = ((await client.run("chat_instructions", { chat: first.chat.id })).data as { instructions?: string }).instructions ?? "";
    expect(acpInstructions).toContain("Project plugins: test (test_");
    expect(acpInstructions).toContain("test_drop_events");
    expect(acpInstructions).toContain("ohmygame MCP tools");
    writeFileSync(path.join(project, "ohmygame.json"), "{}\n");
    expect(texts((await send("told?")).items).at(-1)).toBe("agent:Not told.");
    const session = sessionOf(first.chat.id);
    expect(session).toBeTruthy();

    const edited = await send("edit the notes");
    expect(texts(edited.items).slice(0, 3)).toEqual(["user:edit the notes", "tool:Write notes.txt", "agent:Wrote it."]);
    expect(edited.items.find((item) => item.kind === "tool")).toMatchObject({ step: { action: "edit", target: "notes.txt" } });
    expect(existsSync(path.join(project, "notes.txt"))).toBe(true);

    const toolItems = (await send("check tools")).items.filter((item): item is Extract<ChatItem, { kind: "tool" }> => item.kind === "tool");
    expect(toolItems.map((item) => item.step)).toEqual([
      { action: "command", target: "python3 - <<'EOF' print(1) EOF" },
      { action: "command", target: "npm test" },
      { action: "other", name: "custom_helper" },
      { action: "mcp", server: "ohmygame", name: "test_slow" },
      { action: "mcp", server: "github", name: "create_issue" },
      { action: "other", name: "Plan layout" },
      { action: "other" },
      { action: "search", target: "playerSpeed" },
      { action: "web_fetch", target: "https://example.com/docs" },
      { action: "read", target: "notes.txt" },
    ]);

    await engine.close();
    await start();
    expect(texts((await send("recall")).items).at(-1)).toBe("agent:Messages: 5");
    expect(requests("session/resume").at(-1)!.params.sessionId).toBe(session);
    expect(sessionOf(first.chat.id)).toBe(session);

    // Consecutive pure-text turns without tool calls must keep distinct agent reply items instead of overwriting the earlier one.
    await send("first plain reply");
    await send("second plain reply");
    const shown = ((await client.run("chat_show")).data as { items: ChatItem[] }).items;
    const plainReplies = shown.filter((item): item is Extract<ChatItem, { kind: "agent" }> => item.kind === "agent" && item.text.includes("plain reply"));
    expect(plainReplies.map((item) => item.text)).toEqual(["You said: first plain reply", "You said: second plain reply"]);
    expect(new Set(plainReplies.map((item) => item.id)).size).toBe(2);

    // If the ACP server lost the resumed session, a fresh session opens and receives a handoff of the prior turns.
    await engine.close();
    appendFileSync(path.join(project, ".ohmygame/chats", `${first.chat.id}.jsonl`), `${JSON.stringify({ meta: { session: "gone-acp" } })}\n`);
    await start();
    const recovered = texts((await send("still there?")).items);
    expect(recovered[0]).toBe("user:still there?");
    expect(recovered[1]).toContain("You said: still there?");
    expect(recovered[1]).toContain("Person: first plain reply");
    expect(sessionOf(first.chat.id)).not.toBe("gone-acp");
  });

  test("its permission requests become questions in the chat; always delegates allow_always; OhMyGame MCP and bypass skip prompts", async () => {
    await client.run("chat_start", { agent: "fake", mode: "accept-edits" });
    // OhMyGame catalog MCP tools auto-bypass agent permission prompts without sticking as allow_always.
    const omgMcp = await send("mcp-omg please");
    expect(omgMcp.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(omgMcp.items.find((item) => item.kind === "tool")?.step).toEqual({ action: "mcp", server: "ohmygame", name: "test_slow" });
    expect(texts(omgMcp.items).at(-1)).toBe("agent:Told: once");

    const refused = await sendAndAsk("run the cleanup");
    expect(refused.question).toMatchObject({ title: "Run rm -rf build", always: true });
    await client.run("chat_answer", { question: refused.question.id, answer: "no" });
    expect(await refused.finish()).toMatch(/Fake ACP: Told: reject$/);

    const allowed = await sendAndAsk("run it again");
    await client.run("chat_answer", { question: allowed.question.id, answer: "always" });
    expect(await allowed.finish()).toMatch(/Fake ACP: Told: always$/);
    const again = await send("run once more");
    expect(again.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(texts(again.items).at(-1)).toBe("agent:Told: always");

    // In bypass mode, even a brand-new unapproved command skips prompting without sticking as allow_always.
    await client.run("chat_permissions", { clear: true });
    await client.run("chat_mode", { mode: "bypass" });
    const bypassed = await send("run bypassed");
    expect(bypassed.items.filter((item) => item.kind === "confirm")).toEqual([]);
    expect(texts(bypassed.items).at(-1)).toBe("agent:Told: once");
  });

  test("plan mode uses the agent's own and goes back after; without one the turn is told; either way it changes nothing", async () => {
    await client.run("chat_start", { agent: "fake" });
    const planned = (await client.run("chat_send", { text: "add notes", plan: true })).data as Turn;
    expect(texts(planned.items)).toEqual(["user:add notes", "tool:Write notes.txt", "plan:## Plan (mode plan)\n\n1. Write notes (edit was reject)"]);
    expect(texts((await send("what mode")).items).at(-1)).toBe("agent:Mode: build");

    await engine.close();
    process.env.FAKE_ACP_NO_MODES = "1";
    try {
      await start();
      await client.run("chat_start", { agent: "fake" });
      const told = (await client.run("chat_send", { text: "add notes", plan: true })).data as Turn;
      expect(texts(told.items).at(-1)).toBe("plan:## Plan (mode build)\n\n1. Write notes (edit was reject)");
    } finally {
      delete process.env.FAKE_ACP_NO_MODES;
    }

    await engine.close();
    process.env.FAKE_ACP_LEGACY_MODELS = "1";
    try {
      await start();
      const { models } = (await client.run("chat_models", { agent: "fake" })).data as { models: ChatModel[] };
      expect(models).toEqual([
        { id: "fake-fast", title: "Fake Fast", description: "Quick", default: true },
        { id: "fake-smart", title: "Fake Smart" },
      ]);
      await client.run("chat_start", { agent: "fake", model: "fake-smart" });
      expect(texts((await send("which model")).items).at(-1)).toBe("agent:Model: fake-smart");
      expect(requests("session/set_model")).toEqual([{ method: "session/set_model", params: { sessionId: expect.any(String), modelId: "fake-smart" } }]);
    } finally {
      delete process.env.FAKE_ACP_LEGACY_MODELS;
    }
  });

  test("a turn reports the tokens, context fullness, and cost; elicitation/create becomes a questions card", async () => {
    await client.run("chat_start", { agent: "fake" });
    expect(usages((await send("hello")).items)).toEqual([{ input: 200, cacheRead: 800, cacheWrite: 0, output: 50, costUsd: 0.01, context: { used: 1000, window: 200_000 } }]);
    expect(usages((await send("hello again")).items)).toEqual([{ input: 200, cacheRead: 800, cacheWrite: 0, output: 50, costUsd: expect.closeTo(0.01, 5), context: { used: 2000, window: 200_000 } }]);

    const asked = await sendAndAsk("ask questions", "questions");
    expect(asked.question).toMatchObject({ kind: "questions", questions: [{ id: "q1", question: "Which art style?", other: true, options: [{ label: "(Recommended) Pixel art" }, { label: "Hand-drawn" }] }] });
    // chat.answerAfter defaults to 5 min (300s) for recommended options and can be turned off.
    const defaultAnswerAt = Date.parse((asked.question as { answerAt?: string }).answerAt ?? "");
    expect(defaultAnswerAt - Date.now()).toBeGreaterThan(240_000);
    expect(defaultAnswerAt - Date.now()).toBeLessThanOrEqual(310_000);
    await client.run("chat_answer", { question: asked.question.id, answers: { q1: ["Hand-drawn"] } });
    expect(await asked.finish()).toContain('Elicited: {"action":"accept","content":{"q1":"2"}}');

    await client.run("config_set", { key: "chat.answerAfter", value: "off" }, { yes: true });
    const custom = await sendAndAsk("ask questions again", "questions");
    expect((custom.question as { answerAt?: string }).answerAt).toBeUndefined();
    await client.run("chat_answer", { question: custom.question.id, answers: { q1: ["Voxel"] } });
    expect(await custom.finish()).toContain('Elicited: {"action":"accept","content":{"q1_other":"Voxel"}}');
    await client.run("config_unset", { key: "chat.answerAfter" }, { yes: true });

    const skipped = await sendAndAsk("ask questions once more", "questions");
    await client.run("chat_answer", { question: skipped.question.id, skip: true });
    expect(await skipped.finish()).toContain('Elicited: {"action":"cancel"}');

    // Nullable unions, `enumNames`, scalar numeric choices, and free-text nullable strings map cleanly; `question` tool row is suppressed.
    const rich = await sendAndAsk("ask questions rich", "questions");
    expect(rich.question).toMatchObject({
      kind: "questions",
      questions: [
        { id: "env", question: "Target environment?", other: false, options: [{ label: "Staging" }, { label: "Production" }] },
        { id: "count", question: "How many levels?", other: false, options: [{ label: "One" }, { label: "Three" }] },
        { id: "note", question: "Extra note?", other: true, options: [] },
      ],
    });
    await client.run("chat_answer", { question: rich.question.id, answers: { env: ["Production"], count: ["Three"], note: ["Boss rush"] } });
    const richReply = await rich.finish();
    expect(richReply).toContain('Elicited: {"action":"accept","content":{"env":"prod","count":3,"note":"Boss rush"}}');
    expect(richReply).not.toContain("Ask user");

    // URL-mode elicitations are declined cleanly without showing a form card.
    const urlTurn = await send("ask questions url");
    expect(texts(urlTurn.items).at(-1)).toBe('agent:Elicited: {"action":"decline"}');
    expect(urlTurn.items.filter((item) => item.kind === "questions")).toEqual([]);
  });

  test("stopping cancels the turn; a crash is told in the chat and the next message starts it again", async () => {
    await client.run("chat_start", { agent: "fake" });
    const response = await client.call("chat_send", { text: "slow please" }, { wait: 300 });
    expect("job" in response).toBe(true);
    // Stopped once it is streaming, so there is a turn on the agent's side to cancel.
    for (let tries = 0; tries < 500; tries++) {
      if (texts(((await client.run("chat_show")).data as { items: ChatItem[] }).items).some((text) => text.startsWith("agent:"))) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await client.run("chat_stop");
    // Windows CI is slow to end a turn.
    const done = await client.job((response as { job: JobState }).job.id, 30_000);
    expect("result" in done && withoutUsage(done.result.text)).toMatch(/^Fake ACP: 1\n.*\n {2}— Stopped\.$/s);
    expect(requests("session/cancel").length).toBe(1);

    const crashed = await client.run("chat_send", { text: "die now" }).catch((cause: EngineCallError) => cause.body);
    expect(crashed).toMatchObject({ code: "failed", message: "Fake ACP quit (3): boom: the fake ran out of luck" });
    expect(texts((await send("hello again")).items)).toEqual(["user:hello again", "agent:You said: hello again"]);
  }, 60_000);

  test("stopped while the agent is still starting, the message never goes to it", async () => {
    // The agent starts only when the test lets it: the stop lands while it starts, however busy the machine is.
    const started = path.join(temp, "let-it-start");
    process.env.FAKE_ACP_HOLD_START = started;
    try {
      await client.run("chat_start", { agent: "fake" });
      const response = await client.call("chat_send", { text: "slow please" }, { wait: 0 });
      // Stopped once the message is in the chat: before then there's no turn to stop.
      while (!texts(((await client.run("chat_show")).data as { items: ChatItem[] }).items).some((text) => text.startsWith("user:"))) await new Promise((resolve) => setTimeout(resolve, 10));
      await client.run("chat_stop");
      writeFileSync(started, "");
      const done = await client.job((response as { job: JobState }).job.id, 30_000);
      expect("result" in done && done.result.text).toMatch(/Stopped\.$/);
      expect(requests("session/prompt")).toEqual([]);
    } finally {
      delete process.env.FAKE_ACP_HOLD_START;
    }
  });

  test("signed out, the chat says how to sign in; not installed, how to install", async () => {
    process.env.FAKE_ACP_SIGNED_OUT = "1";
    await client.run("chat_start", { agent: "fake" });
    expect(await failure(client.run("chat_models", { agent: "fake" }))).toMatchObject({ code: "unavailable", message: expect.stringContaining("Fake ACP isn't signed in: run `fake-acp --login` in a terminal") });
    expect(await failure(client.run("chat_send", { text: "hi" }))).toMatchObject({ code: "failed", message: expect.stringContaining("Fake ACP isn't signed in: run `fake-acp --login` in a terminal") });
    // Runtime signed-out is surfaced in `agents` (needs: "signIn") and cleared once a retry succeeds in the same chat.
    expect(((await client.run("agents", {})).data as { agents: { name: string; needs?: string }[] }).agents.find((a) => a.name === "fake")?.needs).toBe("signIn");
    delete process.env.FAKE_ACP_SIGNED_OUT;
    expect(texts((await send("back online")).items)).toContain("agent:You said: back online");
    expect(((await client.run("agents", {})).data as { agents: { name: string; needs?: string }[] }).agents.find((a) => a.name === "fake")?.needs).toBeUndefined();

    await engine.close();
    await start({ fake: acpDriver(SPEC, { program: path.join(temp, "no-agent") }) });
    expect(await failure(client.run("chat_send", { text: "hi" }))).toMatchObject({ code: "unavailable", message: "Fake ACP isn't installed on this computer. Install it with `npm install -g fake-acp` (https://example.com/fake), sign in with `fake-acp --login`, then try again." });
  });

  test("a chat moves to another agent and back: each keeps its session, and one coming back is told only what it missed", async () => {
    await engine.close();
    await start({ fake: acpDriver(SPEC, { program: process.execPath }), other: acpDriver({ ...SPEC, id: "other", title: "Other ACP" }, { program: process.execPath }) });
    const first = (await client.run("chat_start", { agent: "fake", model: "fake-smart" })).data as ChatSummary;
    await send("hello");
    const prompts = () => requests("session/prompt").map((each) => (each.params.prompt as { text?: string }[]).map((block) => block.text ?? "").join("\n"));

    // The first time, the other agent gets the chat so far, the first agent's replies under its name.
    const moved = (await client.run("chat_send", { chat: first.id, agent: "other", text: "told?" })).data as Turn;
    expect(moved.chat).toMatchObject({ agent: "other" });
    expect(moved.chat.model).toBeUndefined();
    expect(moved.items[0]).toMatchObject({ kind: "switched", agent: "other", from: "fake" });
    expect(prompts().at(-1)).toContain("Another agent had this chat until now");
    expect(prompts().at(-1)).toContain("Person: hello\n\nFake ACP: You said: hello");
    expect(texts((await send("edit the notes")).items)).toEqual(["user:edit the notes", "tool:Write notes.txt", "agent:Wrote it.", "changes:"]);

    // Back: the first agent's own session and model, told what it missed and which files changed.
    const back = (await client.run("chat_send", { chat: first.id, agent: "fake", text: "recall" })).data as Turn;
    expect(texts(back.items).at(-1)).toBe("agent:Messages: 2");
    expect(back.chat.model).toBe("fake-smart");
    expect(prompts().at(-1)).toContain("What was said since you left");
    expect(prompts().at(-1)).toContain("Person: told?\n\nOther ACP: Told.");
    expect(prompts().at(-1)).not.toContain("Person: hello");
    expect(prompts().at(-1)).toContain("Files changed since: notes.txt.");
    expect(texts((await send("which model")).items).at(-1)).toBe("agent:Model: fake-smart");

    // And over again: still two sessions.
    await client.run("chat_send", { chat: first.id, agent: "other", text: "recall" });
    expect(texts(((await client.run("chat_show", {})).data as { items: ChatItem[] }).items).at(-1)).toBe("agent:Messages: 3");
    expect(requests("session/new").length).toBe(2);
    const shown = (await client.run("chat_show", {})).text;
    expect(shown).toContain("  ⇄ Other ACP from here on (was Fake ACP)");
    expect(shown).toContain("Fake ACP: You said: hello");
    expect(shown.split("\n").at(-1)).toMatch(/^Used .+ over 6 turns/);

    // Going back to before a switch: the agent now carries on told what was said; the other starts over when it comes back.
    const items = ((await client.run("chat_show", {})).data as { items: ChatItem[] }).items;
    const edit = items.find((item) => item.kind === "user" && item.text === "edit the notes")!;
    expect(texts(((await client.run("chat_edit", { item: edit.id, text: "edit the notes again", conflicts: "overwrite" })).data as Turn).items).at(-1)).toBe("changes:");
    expect(prompts().at(-1)).toContain("This chat resumed from an earlier point");
    expect(prompts().at(-1)).toContain("Person: told?\n\nYou: Told.");
    await client.run("chat_send", { chat: first.id, agent: "fake", text: "told?" });
    expect(prompts().at(-1)).toContain("Another agent had this chat until now");
    expect(requests("session/new").length).toBe(4);

    // Editing a turn with another agent switches CLI in place and hands off only turns before the rewind point.
    const currentItems = ((await client.run("chat_show", {})).data as { items: ChatItem[] }).items;
    const lastUser = currentItems.findLast((item) => item.kind === "user")!;
    const editedSwitch = (await client.run("chat_edit", { chat: first.id, item: lastUser.id, text: "switched on edit", agent: "other", model: "fake-fast" })).data as Turn;
    expect(editedSwitch.chat).toMatchObject({ agent: "other", model: "fake-fast" });
    expect(editedSwitch.items[0]).toMatchObject({ kind: "rewound", from: lastUser.id, edited: true });
    expect(editedSwitch.items[1]).toMatchObject({ kind: "switched", agent: "other", from: "fake" });
    expect(prompts().at(-1)).toContain("switched on edit");
    expect(prompts().at(-1)).toContain("Another agent had this chat until now");
  });

  test("ACP image prompts use the file's real magic-byte MIME type even when misnamed as .png", async () => {
    process.env.FAKE_ACP_IMAGES = "1";
    try {
      const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==", "base64");
      const wrongExt = path.join(temp, "actually-jpeg.png");
      writeFileSync(wrongExt, jpeg);
      const sent = (await client.run("chat_send", { text: "inspect this", images: [wrongExt] })).data as Turn;
      const user = sent.items.find((item) => item.kind === "user")!;
      expect(user.kind === "user" && user.images).toEqual([expect.stringMatching(/\.jpg$/)]);
      expect(texts(sent.items).at(-1)).toContain(`(pictures: image/jpeg ${jpeg.length} B)`);

      // Also verify an already-stored misnamed .png file on disk (e.g. from an older chat retried via chat_edit)
      // still sends image/jpeg rather than trusting its .png extension.
      const savedRel = user.kind === "user" ? user.images![0]! : "";
      const fakePngRel = savedRel.replace(/\.jpg$/, ".png");
      writeFileSync(path.join(project, fakePngRel), jpeg);
      const recordPath = path.join(project, ".ohmygame/chats", `${sent.chat.id}.jsonl`);
      writeFileSync(recordPath, readFileSync(recordPath, "utf8").replace(savedRel, fakePngRel));
      await engine.close();
      await start();
      const retried = (await client.run("chat_edit", { chat: sent.chat.id, item: user.id })).data as Turn;
      expect(texts(retried.items).at(-1)).toContain(`(pictures: image/jpeg ${jpeg.length} B)`);
    } finally {
      delete process.env.FAKE_ACP_IMAGES;
    }
  });

  test("fresh ACP sessions keep slash commands at offset 0 and keep control commands clean of instructions (#2077)", async () => {
    // Pure control slash command on a fresh session: no instructions attached, and instructions survive a process restart/resume.
    const restarted = (await client.run("chat_start", { agent: "fake" })).data as ChatSummary;
    expect(texts((await send("/usage", { chat: restarted.id })).items).at(-1)).toBe("agent:Usage: 0 tokens");
    expect(requests("session/prompt").at(-1)!.params.prompt).toEqual([{ type: "text", text: "/usage" }]);
    await engine.close();
    await start();
    expect(texts((await send("told?", { chat: restarted.id })).items).at(-1)).toBe("agent:Told.");
    expect(texts((await send("told?", { chat: restarted.id })).items).at(-1)).toBe("agent:Not told.");

    // Pure control slash command on a fresh session in the same process also defers instructions to the next substantive turn.
    const first = (await client.run("chat_start", { agent: "fake" })).data as ChatSummary;
    expect(texts((await send("/usage", { chat: first.id })).items).at(-1)).toBe("agent:Usage: 0 tokens");
    expect(requests("session/prompt").at(-1)!.params.prompt).toEqual([{ type: "text", text: "/usage" }]);
    expect(texts((await send("told?", { chat: first.id })).items).at(-1)).toBe("agent:Told.");
    expect(texts((await send("told?", { chat: first.id })).items).at(-1)).toBe("agent:Not told.");

    // Substantive slash commands (`/init`) still receive first-turn instructions (after the command) and honor fallback plan mode.
    const initChat = (await client.run("chat_start", { agent: "fake" })).data as ChatSummary;
    await send("/init", { chat: initChat.id });
    const initPrompt = requests("session/prompt").at(-1)!.params.prompt as { type: string; text?: string }[];
    expect(initPrompt[0]?.text).toBe("/init");
    expect(initPrompt[1]?.text).toMatch(/^\n\n<instructions from OhMyGame>/);
    expect(texts((await send("told?", { chat: initChat.id })).items).at(-1)).toBe("agent:Not told.");

    // Prompt-carrying slash command (`/goal`) on a fresh session: user command stays at offset 0 while instructions follow cleanly.
    const second = (await client.run("chat_start", { agent: "fake" })).data as ChatSummary;
    expect(texts((await send("/goal polish the boss fight", { chat: second.id })).items).at(-1)).toBe("agent:Goal started: polish the boss fight (told=true)");
    const goalPrompt = requests("session/prompt").at(-1)!.params.prompt as { type: string; text?: string }[];
    expect(goalPrompt[0]?.text).toBe("/goal polish the boss fight");
    expect(goalPrompt[1]?.text).toMatch(/^\n\n<instructions from OhMyGame>/);
    expect(texts((await send("told?", { chat: second.id })).items).at(-1)).toBe("agent:Not told.");

    // Fallback plan mode (`planOnly`) also keeps leading slash commands at offset 0 instead of prepending `[Plan mode: ...]`.
    process.env.FAKE_ACP_NO_MODES = "1";
    try {
      const third = (await client.run("chat_start", { agent: "fake" })).data as ChatSummary;
      const planned = (await client.run("chat_send", { chat: third.id, text: "/goal design the boss", plan: true })).data as Turn;
      expect(texts(planned.items).at(-1)).toBe("plan:Goal started: design the boss (told=true)");
      const planPrompt = requests("session/prompt").at(-1)!.params.prompt as { type: string; text?: string }[];
      expect(planPrompt[0]?.text).toMatch(/^\/goal design the boss\n\n\[Plan mode:/);
    } finally {
      delete process.env.FAKE_ACP_NO_MODES;
    }
  });

  test("filters thought_level per model via availableModels variants and clears incompatible persisted effort on model switch (#1249)", async () => {
    process.env.FAKE_ACP_MODEL_LEVELS = "1";
    try {
      const { models } = (await client.run("chat_models", { agent: "fake", refresh: true })).data as { models: ChatModel[] };
      expect(models).toEqual([
        { id: "fake-fast", title: "Fake Fast", description: "Quick" },
        { id: "fake-smart", title: "Fake Smart", default: true, efforts: ["low", "high"], defaultEffort: "low" },
      ]);
      // Server-echoed config_option_update after setting thought_level must not overwrite the model's original default (#ownThought).
      process.env.FAKE_ACP_ECHO_CONFIG = "1";
      const started = (await client.run("chat_start", { agent: "fake", model: "fake-smart" })).data as ChatSummary;
      const high = (await client.run("chat_send", { chat: started.id, text: "what effort", effort: "high" })).data as Turn;
      expect(texts(high.items).at(-1)).toBe("agent:Effort: high");
      const reset = (await client.run("chat_send", { chat: started.id, text: "what effort", effort: "default" })).data as Turn;
      expect(texts(reset.items).at(-1)).toBe("agent:Effort: low");
      expect(reset.chat.effort).toBeUndefined();
      // Switching to fake-fast (which has no thought_level option) clears effort and never sends an invalid thought_level config option.
      const switched = (await client.run("chat_send", { chat: started.id, text: "which model", model: "fake-fast" })).data as Turn;
      expect(texts(switched.items).at(-1)).toBe("agent:Model: fake-fast");
      expect(switched.chat.effort).toBeUndefined();
      // Even if an older chat persisted an incompatible effort for fake-fast, the ACP session skips sending it instead of failing.
      await engine.close();
      appendFileSync(path.join(project, ".ohmygame/chats", `${started.id}.jsonl`), `${JSON.stringify({ meta: { effort: "high" } })}\n`);
      await start();
      const resumed = (await client.run("chat_send", { chat: started.id, text: "which model" })).data as Turn;
      expect(texts(resumed.items).at(-1)).toBe("agent:Model: fake-fast");
    } finally {
      delete process.env.FAKE_ACP_MODEL_LEVELS;
      delete process.env.FAKE_ACP_ECHO_CONFIG;
    }
  });

  test("plugins add agents: the bundled ones always, an installed one's too; a bad list adds none", async () => {
    await engine.close();
    const home = path.join(temp, "home");
    const plugin = (name: string, agents: unknown, icon?: string) => {
      mkdirSync(path.join(home, "plugins", name, "assets"), { recursive: true });
      if (icon) writeFileSync(path.join(home, "plugins", name, icon), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>');
      writeFileSync(path.join(home, "plugins", name, "omg-plugin.json"), JSON.stringify({ name, version: "1.0.0", description: "Agents", ...(icon ? { icon } : {}), agents }));
    };
    plugin("mine", [{ id: "mine", title: "Mine", driver: "acp", command: "node", args: ["mine.js"] }], "assets/icon.svg");
    plugin("bad", [{ id: "Bad Id", title: "Bad", driver: "acp", command: "bad" }]);
    writeFileSync(path.join(home, "plugins.json"), JSON.stringify({ plugins: { mine: {}, bad: {} } }));
    engine = await startEngine({ home, modules: [projectModule(), chatModule({ drivers: { fake: acpDriver(SPEC, { program: process.execPath }) }, more: pluginAgents })] });
    client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
    const agents = ((await client.run("agents", {})).data as { agents: { name: string; title: string; installed: boolean; plugin?: string; icon?: string }[] }).agents;
    // The suggested ones first, in their order; then the rest as their plugins come.
    expect(agents.map((agent) => agent.name)).toEqual(["fake", "antigravity", "opencode", "mine"]);
    expect(agents.find((agent) => agent.name === "mine")).toMatchObject({
      title: "Mine",
      installed: true,
      plugin: "mine",
      icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
    });
  });
});

test("usage limits read as OhMyGame reads them: Claude Code's windows and Codex's buckets", () => {
  expect(claudeLimits({ unifiedWindows: { five_hour: { utilization: 1.2, resetsAt: 1800000000 }, seven_day: { utilization: 0.4 } } })).toEqual([
    { id: "claude/five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: 1800000000 },
    { id: "claude/seven_day", usedPercent: 40, windowMinutes: 10080 },
  ]);
  expect(claudeLimits({ rateLimitType: "five_hour", utilization: 1, resetsAt: 1800000000 })).toEqual([{ id: "claude/five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: 1800000000 }]);
  expect(claudeLimits({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1800000000 })).toEqual([{ id: "claude/five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: 1800000000 }]);
  expect(claudeLimits({ status: "rejected", resetsAt: 1800000000 })).toEqual([{ id: "claude/limit", usedPercent: 100, resetsAt: 1800000000 }]);
  expect(claudeLimits({ status: "rejected" })).toEqual([]);
  expect(claudeLimits({ status: "allowed" })).toEqual([]);
  expect(codexLimits({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 12 } } })).toEqual([
    { id: "codex/primary", usedPercent: 100, windowMinutes: 300, resetsAt: 1800000000 },
    { id: "codex/secondary", usedPercent: 12 },
  ]);
});

test("a Claude Code command over several lines is named on one line", () => {
  // H9 (M7): a card read only `Run \` for three generations started on continued lines.
  expect(describeTool("Bash", { command: 'omg gen image "a ship" --wait 0 && \\\n  omg gen image "a foe" --wait 0' }, "/game")).toBe('Ran omg gen image "a ship" --wait 0 && omg gen image "a foe" --wait 0');
  expect(describeTool("Bash", { command: 'python3 -I -c "\nfrom PIL import Image\nprint(1)"' }, "/game")).toBe('Ran python3 -I -c " from PIL import Image print(1)"');
});

test("a Claude Code call's step says what it does for the page to word", () => {
  expect(toolStep("Bash", { command: "omg gen image \\\n  a ship" }, "/game")).toEqual({ action: "command", target: "omg gen image a ship" });
  expect(toolStep("Edit", { file_path: "/game/src/main.js" }, "/game")).toEqual({ action: "edit", target: "src/main.js" });
  expect(toolStep("TodoWrite", {}, "/game")).toEqual({ action: "todo" });
  // Claude Code names MCP tools mcp__<server>__<tool>; the title no longer shows that.
  expect(toolStep("mcp__ohmygame__gen_image", {}, "/game")).toEqual({ action: "mcp", server: "ohmygame", name: "gen_image" });
  expect(describeTool("mcp__ohmygame__gen_image", {}, "/game")).toBe("Used OhMyGame: gen_image");
  expect(toolStep("NotebookEdit", {}, "/game")).toEqual({ action: "other", name: "NotebookEdit" });
});

test("omg chat agents says which agents are here and their versions and the one new chats use, chat.hidden leaves one out, and chat program points to one", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-agents-")));
  const game = path.join(temp, "game");
  mkdirSync(game);
  writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
  const fake = (name: string) => [process.execPath, path.join(root, "test/fixtures", name)];
  const drivers: Record<string, AgentDriver> = { claude: claudeDriver({ command: fake("fake-claude.ts") }), codex: codexDriver({ command: fake("fake-codex.ts") }), other: acpDriver({ id: "other", title: "Other", driver: "acp", command: "omg-no-such-agent", install: { command: "install other", url: "https://example.com", signIn: "other login" } }) };
  const running = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), providersModule(), chatModule({ drivers })] });
  try {
    const client = new EngineClient({ url: running.url, token: running.token, cwd: game });
    const listed = await client.run("agents", {});
    expect((listed.data as { agents: unknown[] }).agents).toEqual([
      { name: "claude", title: "Claude Code", installed: true, hidden: false, default: true, version: "2.9.0 (Claude Code)", install: expect.objectContaining({ signIn: "claude auth login", update: "claude update" }), updateCommand: "claude update", signedIn: true, account: "pat@example.com", authDetail: "Max", program: process.execPath, programSet: null, programFixed: false, identifyAsOhMyGame: true },
      { name: "codex", title: "Codex", installed: true, hidden: false, default: false, version: "codex-cli 0.130.0", install: expect.objectContaining({ signIn: expect.any(String), update: "npm install -g @openai/codex@latest" }), updateCommand: expect.stringMatching(/^(?:npm install -g @openai\/codex@latest|brew upgrade codex|bun add -g @openai\/codex@latest|pnpm add -g @openai\/codex@latest|scoop update codex)$/), signedIn: true, authDetail: "ChatGPT", program: process.execPath, programSet: null, programFixed: false },
      { name: "other", title: "Other", installed: false, hidden: false, default: false, install: expect.any(Object), program: null, programSet: null, programFixed: false },
    ]);
    expect(listed.text.split("\n")[0]).toBe("claude  Claude Code  2.9.0 (Claude Code)  (new chats)");
    expect(listed.text.split("\n")[2]).toMatch(/^other   Other  not installed: /);
    expect((await client.run("chat_start", {})).data).toMatchObject({ agent: "claude" });
    // A hidden one isn't the default and the chat's agents say so.
    await client.run("config_set", { key: "chat.hidden", value: "claude" }, { yes: true });
    expect(((await client.run("chats", {})).data as { agents: { name: string; default: boolean; hidden?: boolean }[] }).agents.slice(0, 2)).toMatchObject([{ name: "claude", hidden: true, default: false }, { name: "codex", default: true }]);
    // Where an agent's program is: kept as OMG_<AGENT> (one the engine started with wins); a path that isn't there is refused.
    await client.run("chat_program", { agent: "other", path: process.execPath }, { yes: true });
    expect(((await client.run("agents", {})).data as { agents: { name: string }[] }).agents.find((agent) => agent.name === "other")).toMatchObject({ installed: true, program: process.execPath, programSet: process.execPath });
    expect(await client.run("chat_program", { agent: "other", path: path.join(temp, "nothing") }, { yes: true }).catch((error: { body: unknown }) => error.body)).toMatchObject({ code: "invalid_input" });
    await client.run("chat_program", { agent: "other" }, { yes: true });
    expect(((await client.run("agents", {})).data as { agents: { name: string }[] }).agents.find((agent) => agent.name === "other")).toMatchObject({ installed: false, programSet: null });

    // Queued `@` mentions resolve against the receiving agent after earlier queued agent switches take effect.
    mkdirSync(path.join(temp, "home", "plugins", "kit", "skills", "kit-maps"), { recursive: true });
    writeFileSync(path.join(temp, "home", "plugins", "kit", "omg-plugin.json"), JSON.stringify({ name: "kit", version: "1.0.0", description: "Maps", skills: "./skills" }));
    writeFileSync(path.join(temp, "home", "plugins", "kit", "skills", "kit-maps", "SKILL.md"), "---\nname: kit-maps\ndescription: Maps.\n---\n");
    writeFileSync(path.join(temp, "home", "plugins.json"), JSON.stringify({ plugins: { kit: {} } }));
    const queuedChat = ((await client.run("chat_start", { agent: "codex", mode: "ask" })).data as ChatSummary).id;
    const waitJob = ((await client.call("chat_send", { chat: queuedChat, text: "need perms" }, { wait: 0 })) as { job: JobState }).job;
    let permQuestion: ChatItem | undefined;
    for (let tries = 0; tries < 200 && !permQuestion; tries++) {
      permQuestion = ((await client.run("chat_show", { chat: queuedChat })).data as { items: ChatItem[] }).items.find((item) => item.kind === "confirm");
      if (!permQuestion) await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(permQuestion).toBeDefined();
    const switchJob = ((await client.call("chat_send", { chat: queuedChat, text: "hello", agent: "claude" }, { wait: 0 })) as { job: JobState }).job;
    const mentionJob = ((await client.call("chat_send", { chat: queuedChat, text: "try @kit-maps" }, { wait: 0 })) as { job: JobState }).job;
    for (let tries = 0; tries < 200; tries++) {
      const shown = (await client.run("chat_show", { chat: queuedChat })).data as { chat: ChatSummary };
      if ((shown.chat.queued?.length ?? 0) === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await client.run("chat_answer", { chat: queuedChat, question: permQuestion!.id, answer: "no" });
    await client.job(waitJob.id, 5_000);
    await client.job(switchJob.id, 5_000);
    const mentionDone = await client.job(mentionJob.id, 5_000);
    const mentionText = "result" in mentionDone ? mentionDone.result.text : "";
    expect(mentionText).toContain("`omg skill show kit-maps --plugin kit`");
    expect(mentionText).not.toContain("`skill_show`");

    // Changing an agent's program invalidates cached models/auth via Chats.programChanged().
    let modelGeneration = 1;
    const swappable: AgentDriver = {
      title: "Swappable",
      installed: () => true,
      program: () => process.execPath,
      models: async () => [{ id: `swap-v${modelGeneration}`, title: `Swap v${modelGeneration}` }],
      start: () => {
        throw new Error("unused");
      },
    };
    const swapEngine = await startEngine({ home: path.join(temp, "home-swap"), modules: [projectModule(), providersModule(), chatModule({ drivers: { swappable } })] });
    try {
      const swapClient = new EngineClient({ url: swapEngine.url, token: swapEngine.token, cwd: game });
      expect(((await swapClient.run("chat_models", { agent: "swappable" })).data as { models: ChatModel[] }).models.map((m) => m.id)).toEqual(["swap-v1"]);
      modelGeneration = 2;
      // Still cached before chat_program runs.
      expect(((await swapClient.run("chat_models", { agent: "swappable" })).data as { models: ChatModel[] }).models.map((m) => m.id)).toEqual(["swap-v1"]);
      await swapClient.run("chat_program", { agent: "swappable", path: process.execPath }, { yes: true });
      expect(((await swapClient.run("chat_models", { agent: "swappable" })).data as { models: ChatModel[] }).models.map((m) => m.id)).toEqual(["swap-v2"]);
    } finally {
      await swapEngine.close();
    }

    // agentUpdateCommand adapts package managers and omits desktop-bundled binaries.
    const codexInstall = { command: "npm install -g @openai/codex", url: "https://github.com/openai/codex", signIn: "codex login", update: "npm install -g @openai/codex@latest" };
    const claudeInstall = { command: "curl -fsSL https://claude.ai/install.sh | bash", url: "https://code.claude.com/docs/en/setup", signIn: "claude auth login", update: "claude update" };
    expect(agentUpdateCommand("claude", "/Users/pat/.local/bin/claude", claudeInstall)).toBe("claude update");
    expect(agentUpdateCommand("claude", "/Users/pat/Library/Application Support/Claude/claude-code/2.1.12/claude", claudeInstall)).toBeUndefined();
    expect(agentUpdateCommand("codex", "/usr/local/bin/codex", codexInstall)).toBe("npm install -g @openai/codex@latest");
    expect(agentUpdateCommand("codex", "/opt/homebrew/Cellar/codex/0.177.0/bin/codex", codexInstall)).toBe("brew upgrade codex");
    expect(agentUpdateCommand("codex", "/Users/pat/.bun/bin/codex", codexInstall)).toBe("bun add -g @openai/codex@latest");
    expect(agentUpdateCommand("codex", "/Users/pat/Library/pnpm/codex", codexInstall)).toBe("pnpm add -g @openai/codex@latest");
    expect(agentUpdateCommand("codex", "C:\\Users\\pat\\scoop\\shims\\codex.exe", codexInstall)).toBe("scoop update codex");
    expect(agentUpdateCommand("codex", "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209\\app\\resources\\codex.exe", codexInstall)).toBeUndefined();
    expect(agentUpdateCommand("codex", "/Applications/Codex.app/Contents/Resources/codex", codexInstall)).toBeUndefined();
  } finally {
    await running.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  }
});

test("an agent that isn't signed in: the doctor, omg chat agents and the chat say how to sign in, and new chats take another", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-signed-out-")));
  const game = path.join(temp, "game");
  mkdirSync(game);
  writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
  const fake = (name: string) => [process.execPath, path.join(root, "test/fixtures", name)];
  // As `claude auth status` says it; the engine asks when it starts. Slower than Codex answers, as on a busy machine.
  process.env.FAKE_CLAUDE_SIGNED_OUT = "slow";
  // Left by the suites above, for a folder that is gone.
  delete process.env.FAKE_CLAUDE_ARGS;
  // Counted, and Codex's second asking held until let go: a list must not wait for it (#1810).
  const claude = claudeDriver({ command: fake("fake-claude.ts") });
  const codex = codexDriver({ command: fake("fake-codex.ts") });
  const asked = { claude: 0, codex: 0 };
  let letGo!: () => void;
  const held = new Promise<void>((resolve) => (letGo = resolve));
  const drivers: Record<string, AgentDriver> = {
    claude: {
      ...claude,
      auth: () => {
        asked.claude++;
        return claude.auth!();
      },
    },
    codex: {
      ...codex,
      auth: async () => {
        if (++asked.codex > 1) await held;
        return codex.auth!();
      },
    },
  };
  const running = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), providersModule(), chatModule({ drivers })] });
  try {
    const client = new EngineClient({ url: running.url, token: running.token, cwd: game });
    // Asked once at a time: the lists asked while the engine's own first asking runs share it.
    const [listed] = await Promise.all([client.run("agents", {}), client.run("chats", {}), client.run("chats", {})]);
    expect(asked).toEqual({ claude: 1, codex: 1 });
    expect((listed.data as { agents: unknown[] }).agents).toEqual([
      expect.objectContaining({ name: "claude", default: false, needs: "signIn", signedIn: false, install: expect.objectContaining({ signIn: "claude auth login" }) }),
      expect.objectContaining({ name: "codex", default: true, signedIn: true, authDetail: "ChatGPT" }),
    ]);
    expect(listed.text.split("\n")[0]).toBe("claude  Claude Code  2.9.0 (Claude Code)  not signed in: claude auth login");
    expect(((await client.run("chats", {})).data as { agents: { name: string; needs?: string }[] }).agents.map((agent) => agent.needs)).toEqual(["signIn", undefined]);
    // A minute on, signed in is still said at once while Codex is asked again.
    const now = Date.now();
    const later = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    try {
      expect(((await client.run("chats", {})).data as { agents: { name: string; needs?: string }[] }).agents.map((agent) => agent.needs)).toEqual(["signIn", undefined]);
    } finally {
      later.mockRestore();
    }
    expect(asked.codex).toBe(2);
    letGo();
    const check = ((await client.run("doctor")).data as { checks: { name: string }[] }).checks.find((each) => each.name === "Agents");
    expect(check).toMatchObject({ status: "warn", code: "agents.someSignedOut", values: { signedOut: "Claude Code" }, commands: [{ label: "Claude Code", command: "claude auth login" }] });
    // Chatting with it anyway: Claude Code's "Please run /login" (a command of its own terminal) is said as what to do here, once.
    await client.run("chat_start", { agent: "claude" });
    await client.run("chat_send", { text: "hi" }).catch(() => {});
    const items = ((await client.run("chat_show", {})).data as { items: { kind: string; text?: string }[] }).items;
    expect(items.filter((item) => item.kind !== "user").map((item) => [item.kind, item.text])).toEqual([["note", CLAUDE_SIGNED_OUT]]);
  } finally {
    delete process.env.FAKE_CLAUDE_SIGNED_OUT;
    await running.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  }
});

test("Codex and Claude Code recognize custom provider and API key configurations without CLI sign-in", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-custom-auth-")));
  try {
    // Codex: custom model_provider with requires_openai_auth = false.
    const codexDir = path.join(temp, "codex");
    mkdirSync(codexDir);
    writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        'model = "custom-model-1"',
        'model_provider = "custom" # inline comment',
        "[model_providers.custom]",
        'name = "My Proxy"',
        'base_url = "https://proxy.example/v1"',
        'wire_api = "responses"',
        "requires_openai_auth = false",
      ].join("\n"),
    );
    expect(await codexCustomAuth(codexDir, {})).toEqual({ signedIn: true, detail: "My Proxy" });

    // Codex: custom provider using env_key only counts as configured when the env var is present.
    writeFileSync(
      path.join(codexDir, "config.toml"),
      ['model_provider = "relay"', "[model_providers.relay]", 'base_url = "https://relay.example/v1"', 'env_key = "RELAY_API_KEY"'].join("\n"),
    );
    expect(await codexCustomAuth(codexDir, {})).toBeUndefined();
    expect(await codexCustomAuth(codexDir, { OPENAI_API_KEY: "sk-unused" })).toBeUndefined();
    expect(await codexCustomAuth(codexDir, { RELAY_API_KEY: "sk-relay" })).toEqual({ signedIn: true, detail: "relay" });

    // Codex: custom provider using env_http_headers or default provider with OPENAI_API_KEY.
    writeFileSync(
      path.join(codexDir, "config.toml"),
      ['model_provider = "hdr"', "[model_providers.hdr]", 'name = "Header Relay"', 'env_http_headers = { "X-Api-Key" = "HDR_KEY" }'].join("\n"),
    );
    expect(await codexCustomAuth(codexDir, {})).toBeUndefined();
    expect(await codexCustomAuth(codexDir, { HDR_KEY: "secret" })).toEqual({ signedIn: true, detail: "Header Relay" });
    rmSync(path.join(codexDir, "config.toml"));
    expect(await codexCustomAuth(codexDir, {})).toBeUndefined();
    expect(await codexCustomAuth(codexDir, { OPENAI_API_KEY: "sk-direct" })).toEqual({ signedIn: true, detail: "API key" });
    // Explicit `model_provider = "openai"` (with or without a `[model_providers.openai]` override table) still honors OPENAI_API_KEY.
    writeFileSync(path.join(codexDir, "config.toml"), 'model_provider = "openai"\n');
    expect(await codexCustomAuth(codexDir, {})).toBeUndefined();
    expect(await codexCustomAuth(codexDir, { OPENAI_API_KEY: "sk-direct" })).toEqual({ signedIn: true, detail: "API key" });
    writeFileSync(
      path.join(codexDir, "config.toml"),
      ['model_provider = "openai"', "[model_providers.openai]", 'name = "OpenAI Proxy"', 'base_url = "https://proxy.example/v1"'].join("\n"),
    );
    expect(await codexCustomAuth(codexDir, {})).toBeUndefined();
    expect(await codexCustomAuth(codexDir, { OPENAI_API_KEY: "sk-direct" })).toEqual({ signedIn: true, detail: "OpenAI Proxy" });

    // Claude Code: settings.json env token, apiKeyHelper, Bedrock/Vertex flags, and empty negative case.
    const claudeDir = path.join(temp, "claude");
    mkdirSync(claudeDir);
    expect(claudeCustomAuth(claudeDir, {})).toBeUndefined();
    writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example", ANTHROPIC_AUTH_TOKEN: "tok-123" } }),
    );
    expect(claudeCustomAuth(claudeDir, {})).toEqual({ signedIn: true, detail: "API key" });
    writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/get-key" }));
    expect(claudeCustomAuth(claudeDir, {})).toEqual({ signedIn: true, detail: "API key helper" });
    writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }));
    expect(claudeCustomAuth(claudeDir, {})).toEqual({ signedIn: true, detail: "Bedrock" });
    rmSync(path.join(claudeDir, "settings.json"));
    expect(claudeCustomAuth(claudeDir, { ANTHROPIC_API_KEY: "sk-ant" })).toEqual({ signedIn: true, detail: "API key" });
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  }
});

test("Pi auth respects a disabled ohmygame provider, and explicit Pi catalog refresh propagates offline errors", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-pi-auth-refresh-")));
  const home = path.join(temp, "home");
  const game = path.join(temp, "game");
  mkdirSync(game);
  writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
  const cloud = await fakeCloud();
  const prev = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY, offline: process.env.PI_OFFLINE, openai: process.env.OPENAI_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY, gemini: process.env.GEMINI_API_KEY };
  process.env.OMG_CLOUD_URL = cloud.url;
  process.env.OMG_AUTH_URL = "http://auth.invalid";
  process.env.OMG_AUTH_KEY = "key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  mkdirSync(home, { recursive: true });
  writeFileSync(
    path.join(home, "account.json"),
    JSON.stringify({ version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } }),
    { mode: 0o600 },
  );
  let running: RunningEngine | undefined;
  try {
    running = await startEngine({ home, modules: [projectModule(), providersModule(), chatModule({ drivers: { pi: piDriver() } })] });
    // Wait for initial gateway `syncPi` so `pi/models.json` reflects the signed-in account's models.
    await fetch(`${running.url}/v1/catalog?settle=3000`, { headers: { authorization: `Bearer ${running.token}` } });
    const client = new EngineClient({ url: running.url, token: running.token, cwd: game });
    const before = ((await client.run("agents", {})).data as { agents: { name: string; signedIn?: boolean; authDetail?: string; needs?: string }[] }).agents[0]!;
    expect(before).toMatchObject({ name: "pi", signedIn: true, authDetail: "OhMyGame" });
    expect(before.needs).toBeUndefined();

    // Signed-in OhMyGame account with no active subscription (relay exposes 0 models) must NOT mark Pi ready.
    cloud.relay.models = [];
    await client.run("account_subscription", { refresh: true });
    const freeTier = ((await client.run("agents", {})).data as { agents: { name: string; signedIn?: boolean; authDetail?: string; needs?: string }[] }).agents[0]!;
    expect(freeTier).toMatchObject({ name: "pi", signedIn: false, needs: "key" });

    // An empty `ohmygame: { models: [] }` entry in pi/models.json must not falsely pass `piHasKey()` as "API key".
    writeFileSync(path.join(piFolder(home), "models.json"), JSON.stringify({ providers: { ohmygame: { models: [] } } }));
    expect(piHasKey(home)).toBe(false);
    const emptyOhMyGame = ((await client.run("agents", {})).data as { agents: { name: string; signedIn?: boolean; authDetail?: string; needs?: string }[] }).agents[0]!;
    expect(emptyOhMyGame).toMatchObject({ name: "pi", signedIn: false, needs: "key" });

    // Restoring subscription models marks Pi ready again; disabling OhMyGame provider falls back to piHasKey().
    cloud.relay.models = undefined;
    await client.run("account_subscription", { refresh: true });
    const restored = ((await client.run("agents", {})).data as { agents: { name: string; signedIn?: boolean; authDetail?: string; needs?: string }[] }).agents[0]!;
    expect(restored).toMatchObject({ name: "pi", signedIn: true, authDetail: "OhMyGame" });

    // Disabling the OhMyGame provider makes Pi fall through to piHasKey() instead of claiming OhMyGame sign-in.
    await client.run("provider_enable", { provider: "ohmygame", enabled: false });
    const disabled = ((await client.run("agents", {})).data as { agents: { name: string; signedIn?: boolean; authDetail?: string; needs?: string }[] }).agents[0]!;
    expect(disabled).toMatchObject({ name: "pi", signedIn: false, needs: "key" });

    // Adding an API key for another provider marks Pi ready via API key.
    await client.run("provider_key", { provider: "openai", value: "sk-test-key" });
    const withKey = ((await client.run("agents", {})).data as { agents: { name: string; signedIn?: boolean; authDetail?: string; needs?: string }[] }).agents[0]!;
    expect(withKey).toMatchObject({ name: "pi", signedIn: true, authDetail: "API key" });
    expect(withKey.needs).toBeUndefined();

    // Explicit catalog refresh fails loudly when offline instead of silently returning [].
    process.env.PI_OFFLINE = "1";
    expect(await failure(client.run("provider_fetch_models", { provider: "openai", refresh: true }))).toMatchObject({ code: "failed", message: expect.stringContaining("offline") });
  } finally {
    for (const [k, v] of [["OMG_CLOUD_URL", prev.cloud], ["OMG_AUTH_URL", prev.auth], ["OMG_AUTH_KEY", prev.key], ["PI_OFFLINE", prev.offline], ["OPENAI_API_KEY", prev.openai], ["ANTHROPIC_API_KEY", prev.anthropic], ["GEMINI_API_KEY", prev.gemini]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await running?.close();
    await cloud.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  }
});

test("hardening: Claude ask fallback avoids user race & remembers default; Pi steer/compact/stopped/handoff; Codex fork fallback & limits errors; catalog refresh & models.dev backoff", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-hardening-")));
  const home = path.join(temp, "home");
  const cwd = path.join(temp, "game");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const prevModelsDev = process.env.OMG_MODELS_DEV_URL;
  let modelsDevServer: http.Server | undefined;
  try {
    // 1. Claude Code: rejecting `"manual"` falls back to `"default"` BEFORE `{ type: "user" }` is written, and remembers `"default"`.
    const claudeScript = path.join(temp, "fake-claude-legacy.mjs");
    writeFileSync(
      claudeScript,
      `import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let mode = "bypassPermissions";
const modesSeen = [];
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    if (m.request.subtype === "initialize") return out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { models: [], commands: [] } } });
    if (m.request.subtype === "get_usage") return out({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: "temporary 503" } });
    if (m.request.subtype === "set_permission_mode") {
      modesSeen.push(m.request.mode);
      if (m.request.mode === "manual") {
        setTimeout(() => out({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: "invalid mode manual" } }), 25);
        return;
      }
      mode = m.request.mode;
      return out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
    }
    return out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
  }
  if (m.type === "user") {
    out({ type: "assistant", session_id: "s1", message: { id: "m-" + modesSeen.length, role: "assistant", content: [{ type: "text", text: JSON.stringify({ mode, modesSeen }) }] } });
    out({ type: "result", subtype: "success", is_error: false, session_id: "s1", total_cost_usd: 0 });
  }
});
`,
    );
    const legacyClaude = claudeDriver({ command: [process.execPath, claudeScript] });
    // Transient `get_usage` error rejects instead of silently returning [].
    await expect(legacyClaude.limits!({ cwd, env: { OMG_HOME: home } })).rejects.toThrow("temporary 503");
    let claudeText = "";
    let claudeDone: (() => void) | undefined;
    const claudeSession = legacyClaude.start(
      { cwd, env: { OMG_HOME: home }, permission: "ask" },
      {
        session() {},
        text(_id, delta) { claudeText += delta; },
        tool() {},
        confirm: async () => "no",
        questions: async () => undefined,
        ended() { claudeDone?.(); },
        exited() {},
      },
    );
    const runClaude = async (msg: { text: string; plan?: boolean }) => {
      claudeText = "";
      await new Promise<void>((resolve) => {
        claudeDone = resolve;
        claudeSession.send({ text: msg.text, images: [], ...(msg.plan ? { plan: true } : {}) });
      });
      return JSON.parse(claudeText) as { mode: string; modesSeen: string[] };
    };
    const t1 = await runClaude({ text: "first" });
    expect(t1.mode).toBe("default");
    expect(t1.modesSeen).toEqual(["manual", "default"]);
    const t2 = await runClaude({ text: "plan", plan: true });
    expect(t2.mode).toBe("plan");
    const t3 = await runClaude({ text: "back to ask" });
    expect(t3.mode).toBe("default");
    // `"manual"` was never retried after being rejected once.
    expect(t3.modesSeen).toEqual(["manual", "default", "plan", "default"]);
    await claudeSession.close();

    // 2. Codex: missing thread on `thread/fork` falls back to `thread/start` + `fallbackHandoff`; `limits()` rejects on transient 500 and returns [] on API-key auth error.
    const codexScript = path.join(temp, "fake-codex-hardening.mjs");
    writeFileSync(
      codexScript,
      `import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return out({ id: m.id, result: {} });
  if (m.method === "thread/fork") return out({ id: m.id, error: { code: -32600, message: "thread not found" } });
  if (m.method === "thread/start") return out({ id: m.id, result: { thread: { id: "fresh-thread" }, model: "gpt-5" } });
  if (m.method === "turn/start") {
    const text = (m.params.input ?? []).map((p) => p.text ?? "").join("");
    out({ id: m.id, result: { turn: { id: "t1" } } });
    out({ method: "item/agentMessage/delta", params: { itemId: "a1", delta: text } });
    out({ method: "turn/completed", params: { turn: { id: "t1", status: "completed" } } });
    return;
  }
  if (m.method === "account/rateLimits/read") {
    const mode = process.env.FAKE_LIMIT_MODE;
    if (mode === "apikey") return out({ id: m.id, error: { code: -32000, message: "ChatGPT authentication required" } });
    return out({ id: m.id, error: { code: -32000, message: "HTTP 503 upstream unavailable" } });
  }
});
`,
    );
    const testCodex = codexDriver({ command: [process.execPath, codexScript] });
    await expect(testCodex.limits!({ cwd, env: { OMG_HOME: home, FAKE_LIMIT_MODE: "503" } })).rejects.toThrow("503");
    expect(await testCodex.limits!({ cwd, env: { OMG_HOME: home, FAKE_LIMIT_MODE: "apikey" } })).toEqual([]);
    let codexSessionId = "";
    let codexText = "";
    let codexDone: (() => void) | undefined;
    const codexSession = testCodex.start(
      { cwd, env: { OMG_HOME: home }, fork: { session: "missing-thread" }, fallbackHandoff: () => "\n\n(HANDOFF_SUMMARY)" },
      {
        session(id) { codexSessionId = id; },
        text(_id, delta) { codexText += delta; },
        tool() {},
        confirm: async () => "no",
        questions: async () => undefined,
        ended() { codexDone?.(); },
        exited() {},
      },
    );
    await new Promise<void>((resolve) => {
      codexDone = resolve;
      codexSession.send({ text: "hello after fork", images: [] });
    });
    expect(codexSessionId).toBe("fresh-thread");
    expect(codexText).toContain("hello after fork");
    expect(codexText).toContain("HANDOFF_SUMMARY");
    await codexSession.close();

    // 3. Pi: `/compact` runs `set_model` first; `steer()` fails cleanly when not streaming / raced with `agent_settled` and calls `clear_queue`; `send()` catch honors `#stopped` and keeps `#resumeLost`.
    const piScript = path.join(temp, "fake-pi-hardening.mjs");
    writeFileSync(
      piScript,
      `import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const order = [];
let promptCount = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  order.push(m.type);
  if (m.type === "get_state") return out({ id: m.id, type: "response", command: m.type, success: true, data: { sessionId: "pi-1", model: { provider: "openai", id: "default" } } });
  if (m.type === "set_model") return out({ id: m.id, type: "response", command: m.type, success: true, data: { provider: m.provider, id: m.modelId } });
  if (m.type === "compact") return out({ id: m.id, type: "response", command: m.type, success: true, data: { order: [...order] } });
  if (m.type === "get_fork_messages") return out({ id: m.id, type: "response", command: m.type, success: true, data: { messages: [] } });
  if (m.type === "get_session_stats") return out({ id: m.id, type: "response", command: m.type, success: true, data: {} });
  if (m.type === "clear_queue") return out({ id: m.id, type: "response", command: m.type, success: true, data: { steering: [], followUp: [] } });
  if (m.type === "abort") return out({ id: m.id, type: "response", command: m.type, success: true });
  if (m.type === "prompt") {
    promptCount++;
    if (m.message.includes("fail-once") && promptCount === 1) {
      return out({ id: m.id, type: "response", command: m.type, success: false, error: "transient error" });
    }
    if (m.message.includes("hang-stop")) {
      setTimeout(() => out({ id: m.id, type: "response", command: m.type, success: false, error: "aborted" }), 30);
      return;
    }
    out({ id: m.id, type: "response", command: m.type, success: true, data: { disposition: "started" } });
    out({ type: "agent_start" });
    out({ type: "message_start", message: { role: "assistant" } });
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: m.message + " :: " + order.join(",") } });
    if (m.message.includes("settle-on-steer")) return;
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (m.type === "steer") {
    // Simulate turn settling right before Pi responds to steer.
    out({ type: "agent_settled", aborted: false });
    out({ id: m.id, type: "response", command: m.type, success: true, data: { disposition: "queued" } });
    return;
  }
  out({ id: m.id, type: "response", command: m.type, success: true, data: {} });
});
`,
    );
    const testPi = piDriver({ command: [process.execPath, piScript] });
    let piText = "";
    const piTools: { title: string; status: string; step?: unknown }[] = [];
    let piOutcome: { stopped?: boolean; error?: string } | undefined;
    let piDone: (() => void) | undefined;
    const piSession = testPi.start(
      { cwd, env: { OMG_HOME: home }, resume: "missing-pi-session", model: "openai/gpt-5", fallbackHandoff: () => "\n\n(PI_HANDOFF)" },
      {
        session() {},
        text(_id, delta) { piText += delta; },
        tool(_id, title, status, _detail, step) { piTools.push({ title, status, step }); },
        confirm: async () => "no",
        questions: async () => undefined,
        ended(outcome) { piOutcome = outcome; piDone?.(); },
        exited() {},
      },
    );
    // Compact runs set_model first.
    await new Promise<void>((resolve) => {
      piDone = resolve;
      piSession.send({ text: "/compact", images: [] });
    });
    expect(piOutcome).toEqual({});
    expect(piTools.at(-1)).toMatchObject({ title: "Summarized the conversation to free up context", status: "done", step: { action: "other", name: "context_compaction" } });
    // Prompt failure preserves `#resumeLost` so the retry still delivers `PI_HANDOFF`.
    await new Promise<void>((resolve) => {
      piDone = resolve;
      piSession.send({ text: "fail-once", images: [] });
    });
    expect(piOutcome?.error).toContain("transient error");
    piText = "";
    await new Promise<void>((resolve) => {
      piDone = resolve;
      piSession.send({ text: "retry-ok", images: [] });
    });
    expect(piText).toContain("PI_HANDOFF");
    expect(piText.indexOf("set_model")).toBeLessThan(piText.indexOf("compact"));
    // Stopping while `prompt` is in flight ends as `{ stopped: true }` instead of an error.
    await new Promise<void>((resolve) => {
      piDone = resolve;
      piSession.send({ text: "hang-stop", images: [] });
      setTimeout(() => piSession.stop(), 10);
    });
    expect(piOutcome).toEqual({ stopped: true });
    // `steer()` when `agent_settled` races ahead of steer's response returns `false` and clears Pi's stale queue.
    const turnDone = new Promise<void>((resolve) => {
      piDone = resolve;
    });
    piText = "";
    piSession.send({ text: "settle-on-steer", images: [] });
    for (let tries = 0; tries < 50 && !piText.includes("settle-on-steer"); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    let acceptedCalled = false;
    const steeredOk = await piSession.steer!({ text: "late steer", images: [] }, () => {
      acceptedCalled = true;
    });
    await turnDone;
    expect(steeredOk).toBe(false);
    expect(acceptedCalled).toBe(false);
    // Next turn observes `clear_queue` before `abort` (from stop) and after the raced steer.
    piText = "";
    await new Promise<void>((resolve) => {
      piDone = resolve;
      piSession.send({ text: "after-steer", images: [] });
    });
    expect(piText).toContain("clear_queue,abort");
    expect(piText).toMatch(/steer,.*clear_queue/);
    await piSession.close();

    // 4. `maybeRefreshPiCatalog`: short retry backoff on failure, in-flight deduplication, and partial store updates still notify.
    const piHome = path.join(temp, "pi-catalog-home");
    mkdirSync(piFolder(piHome), { recursive: true });
    const storeFile = path.join(piFolder(piHome), "models-store.json");
    const changes: string[] = [];
    const unwatch = providerKeys(piHome).onChange((id) => changes.push(id));
    let clock = 10_000_000;
    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const firstRefresh = maybeRefreshPiCatalog(piHome, {
      forceInTests: true,
      now: () => clock,
      refresh: async () => {
        refreshCalls++;
        // Partial update written before one provider fails.
        writeFileSync(storeFile, JSON.stringify({ version: 1, providers: { openai: { models: ["gpt-5"] } } }));
        await refreshGate;
        throw new Error("one provider failed");
      },
    });
    // Concurrent call while in-flight is deduplicated.
    expect(maybeRefreshPiCatalog(piHome, { forceInTests: true, now: () => clock, refresh: async () => { refreshCalls++; } })).toBeUndefined();
    releaseRefresh();
    await firstRefresh;
    expect(refreshCalls).toBe(1);
    expect(changes).toEqual(["pi-catalog"]);
    // Within 5-min retry backoff: skipped.
    clock += 60_000;
    expect(maybeRefreshPiCatalog(piHome, { forceInTests: true, now: () => clock, refresh: async () => { refreshCalls++; } })).toBeUndefined();
    // After 6 min (< 4h): retries instead of being locked out for 4 hours even though the partial update touched models-store.json!
    clock += 5 * 60_000;
    await maybeRefreshPiCatalog(piHome, {
      forceInTests: true,
      now: () => clock,
      refresh: async () => {
        refreshCalls++;
        writeFileSync(storeFile, JSON.stringify({ version: 1, providers: { openai: { models: ["gpt-5", "gpt-5.2"] } } }));
      },
    });
    expect(refreshCalls).toBe(2);
    expect(changes).toEqual(["pi-catalog", "pi-catalog"]);
    // After full success, locked out for the normal 4h TTL.
    clock += 60 * 60_000;
    expect(maybeRefreshPiCatalog(piHome, { forceInTests: true, now: () => clock, refresh: async () => { refreshCalls++; } })).toBeUndefined();
    unwatch();

    // 5. `lookupModelsDev`: in-flight deduplication (decoupled from one caller's abort) + negative backoff on failure.
    let hits = 0;
    let status = 200;
    let delayMs = 40;
    modelsDevServer = http.createServer((_req, res) => {
      hits++;
      setTimeout(() => {
        if (status !== 200) {
          res.writeHead(status);
          res.end("down");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ openai: { models: { "gpt-5": { name: "GPT-5", reasoning: true, limit: { context: 400000, output: 65536 } } } } }));
      }, delayMs);
    });
    await new Promise<void>((resolve) => modelsDevServer!.listen(0, "127.0.0.1", resolve));
    const port = (modelsDevServer.address() as { port: number }).port;
    process.env.OMG_MODELS_DEV_URL = `http://127.0.0.1:${port}/ok.json`;
    const abortOne = new AbortController();
    const p1 = lookupModelsDev(["gpt-5"], "openai-responses", "openai", abortOne.signal);
    const p2 = lookupModelsDev(["gpt-5"], "openai-responses", "openai");
    abortOne.abort();
    expect(await p1).toEqual({});
    expect(await p2).toEqual({ "gpt-5": { name: "GPT-5", reasoning: true, contextWindow: 400000, maxTokens: 65536 } });
    expect(hits).toBe(1);

    // Negative backoff on 503: second call returns {} immediately without hitting the server again.
    status = 503;
    delayMs = 5;
    hits = 0;
    process.env.OMG_MODELS_DEV_URL = `http://127.0.0.1:${port}/fail.json`;
    expect(await lookupModelsDev(["gpt-5"], "openai-responses", "openai")).toEqual({});
    expect(await lookupModelsDev(["gpt-5"], "openai-responses", "openai")).toEqual({});
    expect(hits).toBe(1);
  } finally {
    if (prevModelsDev === undefined) delete process.env.OMG_MODELS_DEV_URL;
    else process.env.OMG_MODELS_DEV_URL = prevModelsDev;
    if (modelsDevServer) {
      modelsDevServer.closeAllConnections();
      await new Promise<void>((resolve) => modelsDevServer!.close(() => resolve()));
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  }
});

test("providers: isolates shared-env Pi pairs and drives OAuth and multi-step cloud sign-in through the catalog", async () => {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-provider-auth-")));
  const home = path.join(temp, "home");
  const authPath = path.join(home, "pi", "auth.json");
  const readStoredAuth = (): Record<string, unknown> => (existsSync(authPath) ? (JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>) : {});
  const writeStoredAuth = (next: Record<string, unknown>) => {
    mkdirSync(path.dirname(authPath), { recursive: true });
    writeFileSync(authPath, JSON.stringify(next, null, 2));
  };

  let receivedDeviceId: string | undefined;
  let cancelObserved = false;
  const fakeRuntime: PiRuntimeLike = {
    getProviders: () => [
      { id: "github-copilot", name: "GitHub Copilot", auth: { oauth: { name: "GitHub Copilot" }, apiKey: { name: "GitHub Copilot token", login: true } } },
      { id: "amazon-bedrock", name: "Amazon Bedrock", auth: { apiKey: { name: "AWS credentials or bearer token", login: true } } },
      { id: "openai", name: "OpenAI", auth: { oauth: { name: "OpenAI (ChatGPT subscription)", loginLabel: "Sign in with ChatGPT" }, apiKey: { name: "OpenAI API key", login: true } } },
    ],
    getProvider(id) {
      return this.getProviders().find((provider) => provider.id === id);
    },
    getModels: () => [],
    async login(providerId, method, interaction, opts) {
      receivedDeviceId = opts?.getDeviceId?.();
      if (providerId === "github-copilot" && method === "oauth") {
        const domain = await interaction.prompt({
          type: "text",
          message: "GitHub Enterprise URL/domain (blank for github.com)",
          placeholder: "company.ghe.com",
        });
        interaction.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://github.com/login/device" });
        writeStoredAuth({ ...readStoredAuth(), [providerId]: { type: "oauth", access: `gh-tok-${domain || "public"}`, refresh: "gh-ref" } });
        return;
      }
      if (providerId === "amazon-bedrock" && method === "api_key") {
        const mode = await interaction.prompt({
          type: "select",
          message: "Select Amazon Bedrock authentication method:",
          options: [
            { id: "bearer-token", label: "Bearer token" },
            { id: "credential-chain", label: "Existing AWS credential chain" },
          ],
        });
        if (mode === "credential-chain") {
          await interaction.prompt({ type: "text", message: "Configure AWS credentials, then press Enter to continue" });
          writeStoredAuth({ ...readStoredAuth(), [providerId]: { type: "api_key" } });
          return;
        }
        const token = await interaction.prompt({ type: "secret", message: `Enter ${mode}` });
        writeStoredAuth({ ...readStoredAuth(), [providerId]: { type: "api_key", key: token } });
        return;
      }
      if (providerId === "openai" && method === "oauth") {
        interaction.notify({ type: "auth_url", url: "https://auth.openai.example/start" });
        const pending = new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            cancelObserved = true;
            reject(new Error("aborted"));
          };
          interaction.signal.addEventListener("abort", onAbort, { once: true });
          void interaction.prompt({ type: "manual_code", message: "Paste redirect URL" }).then(
            (code) => {
              interaction.signal.removeEventListener("abort", onAbort);
              writeStoredAuth({ ...readStoredAuth(), openai: { type: "oauth", access: `oa-${code}`, refresh: "oa-ref" } });
              resolve();
            },
            (cause) => {
              interaction.signal.removeEventListener("abort", onAbort);
              reject(cause);
            },
          );
        });
        await pending;
        return;
      }
      throw new Error(`Unexpected login: ${providerId} ${method}`);
    },
    async logout(providerId) {
      const current = readStoredAuth();
      delete current[providerId];
      writeStoredAuth(current);
    },
  };

  let engine: RunningEngine | undefined;
  try {
    engine = await startEngine({
      home,
      modules: [providersModule({ createPiRuntime: async () => fakeRuntime })],
    });
    const client = new EngineClient({ url: engine.url, token: engine.token });
    const authEvents: ProviderAuthEvent[] = [];
    const sse = await fetch(`${engine.url}/v1/events`, { headers: { authorization: `Bearer ${engine.token}` } });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const pumpSse = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
          const frames = sseBuffer.split("\n\n");
          sseBuffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
            if (!dataLine) continue;
            const envelope = JSON.parse(dataLine.slice(5).trim()) as { type: string; data: unknown };
            if (envelope.type === "provider.auth") authEvents.push(envelope.data as ProviderAuthEvent);
          }
        }
      } catch {
        // Closed on teardown.
      }
    })();

    // 1. Shared-env isolation: moonshotai-cn and opencode-go get isolated $OMG_PROVIDER_KEY_* refs in models.json.
    await client.run("provider_key", { provider: "moonshotai-cn", value: "cn-moonshot-secret" });
    await client.run("provider_key", { provider: "opencode-go", value: "go-opencode-secret" });
    expect(providerKeys(home).env()).toMatchObject({
      OMG_PROVIDER_KEY_MOONSHOTAI_CN: "cn-moonshot-secret",
      OMG_PROVIDER_KEY_OPENCODE_GO: "go-opencode-secret",
    });
    expect(providerKeys(home).env()).not.toHaveProperty("MOONSHOT_API_KEY");
    expect(providerKeys(home).env()).not.toHaveProperty("OPENCODE_API_KEY");
    expect(readPiModels(home).providers).toMatchObject({
      "moonshotai-cn": { apiKey: "$OMG_PROVIDER_KEY_MOONSHOTAI_CN" },
      "opencode-go": { apiKey: "$OMG_PROVIDER_KEY_OPENCODE_GO" },
    });
    expect(readPiModels(home).providers).not.toHaveProperty("moonshotai");
    expect(readPiModels(home).providers).not.toHaveProperty("opencode");
    // Disabling opencode-go drops its models.json apiKey ref without touching moonshotai-cn.
    await client.run("provider_enable", { provider: "opencode-go", enabled: false });
    expect(readPiModels(home).providers).not.toHaveProperty("opencode-go");
    expect(readPiModels(home).providers).toMatchObject({ "moonshotai-cn": { apiKey: "$OMG_PROVIDER_KEY_MOONSHOTAI_CN" } });
    // Clear both so piHasKey starts false for the OAuth test below.
    await client.run("provider_key", { provider: "moonshotai-cn", value: "" });
    await client.run("provider_key", { provider: "opencode-go", value: "" });
    expect(piHasKey(home)).toBe(false);

    // 2. OAuth device-code + optional prompt flow (GitHub Copilot) updates piHasKey, provider list, enable, and logout.
    const started = (await client.run("provider_login", { provider: "github-copilot", method: "oauth", background: true })).data as {
      operationId: string;
      events: ProviderAuthEvent[];
    };
    const domainPrompt = started.events.find((event): event is Extract<ProviderAuthEvent, { type: "prompt" }> => event.type === "prompt");
    expect(domainPrompt?.prompt).toMatchObject({ type: "text", optional: true });
    expect(receivedDeviceId).toMatch(/^[0-9a-f-]{36}$/i);
    const finished = (await client.run("provider_auth_respond", { operation: started.operationId, prompt: domainPrompt!.promptId, value: "" })).data as {
      events: ProviderAuthEvent[];
      finished: boolean;
    };
    expect(finished.finished).toBe(true);
    expect(finished.events.some((event) => event.type === "notification" && event.notification.type === "device_code" && event.notification.userCode === "ABCD-1234")).toBe(true);
    expect(finished.events.at(-1)).toMatchObject({ type: "completed" });
    expect(piHasKey(home)).toBe(true);
    const listAfterOAuth = ((await client.run("providers", {})).data as { providers: { id: string; set: boolean; authType?: string }[] }).providers;
    expect(listAfterOAuth.find((p) => p.id === "github-copilot")).toMatchObject({ set: true, authType: "oauth" });
    await client.run("provider_enable", { provider: "github-copilot", enabled: false });
    expect(piHasKey(home)).toBe(false);
    await client.run("provider_enable", { provider: "github-copilot", enabled: true });
    expect(piHasKey(home)).toBe(true);
    await client.run("provider_logout", { provider: "github-copilot" });
    expect(piHasKey(home)).toBe(false);

    // 3. Multi-step cloud auth (Amazon Bedrock): select + secret validation + stored credential.
    const bedrockStart = (await client.run("provider_login", { provider: "amazon-bedrock", method: "api_key", background: true })).data as {
      operationId: string;
      events: ProviderAuthEvent[];
    };
    const selectPrompt = bedrockStart.events.find((event): event is Extract<ProviderAuthEvent, { type: "prompt" }> => event.type === "prompt");
    expect(selectPrompt?.prompt.type).toBe("select");
    const step2 = (await client.run("provider_auth_respond", { operation: bedrockStart.operationId, prompt: selectPrompt!.promptId, value: "bearer-token" })).data as {
      events: ProviderAuthEvent[];
    };
    const secretPrompt = [...step2.events].reverse().find((event): event is Extract<ProviderAuthEvent, { type: "prompt" }> => event.type === "prompt");
    expect(secretPrompt?.prompt.type).toBe("secret");
    await expect(
      client.run("provider_auth_respond", { operation: bedrockStart.operationId, prompt: secretPrompt!.promptId, value: "bad token with spaces" }),
    ).rejects.toThrow(/printable ASCII/);
    const bedrockDone = (await client.run("provider_auth_respond", { operation: bedrockStart.operationId, prompt: secretPrompt!.promptId, value: "br-token-123" })).data as {
      finished: boolean;
    };
    expect(bedrockDone.finished).toBe(true);
    expect(piHasKey(home)).toBe(true);
    await client.run("provider_logout", { provider: "amazon-bedrock" });
    expect(piHasKey(home)).toBe(false);

    // 3b. Amazon Bedrock existing credential-chain: optional Enter prompt + bare `{ type: "api_key" }` is active.
    const chainStart = (await client.run("provider_login", { provider: "amazon-bedrock", method: "api_key", background: true })).data as {
      operationId: string;
      events: ProviderAuthEvent[];
    };
    const chainSelect = chainStart.events.find((event): event is Extract<ProviderAuthEvent, { type: "prompt" }> => event.type === "prompt");
    const chainStep2 = (await client.run("provider_auth_respond", { operation: chainStart.operationId, prompt: chainSelect!.promptId, value: "credential-chain" })).data as {
      events: ProviderAuthEvent[];
    };
    const enterPrompt = [...chainStep2.events].reverse().find((event): event is Extract<ProviderAuthEvent, { type: "prompt" }> => event.type === "prompt");
    expect(enterPrompt?.prompt).toMatchObject({ type: "text", optional: true });
    const chainDone = (await client.run("provider_auth_respond", { operation: chainStart.operationId, prompt: enterPrompt!.promptId, value: "" })).data as {
      finished: boolean;
    };
    expect(chainDone.finished).toBe(true);
    expect(piHasKey(home)).toBe(true);
    await client.run("provider_logout", { provider: "amazon-bedrock" });
    expect(piHasKey(home)).toBe(false);

    // 4. OpenAI OAuth cancel + manual redirect completion drops proxy baseUrl while OAuth is active,
    // and switching to API key clears the shadowed OAuth credential and restores the saved Base URL.
    await client.run("provider_url", { provider: "openai", url: "https://relay.example.test/v1" });
    expect(readPiModels(home).providers).toMatchObject({ openai: { baseUrl: "https://relay.example.test/v1" } });
    const cancelOp = (await client.run("provider_login", { provider: "openai", method: "oauth", background: true })).data as { operationId: string };
    const cancelled = (await client.run("provider_auth_cancel", { operation: cancelOp.operationId })).data as { events: ProviderAuthEvent[]; finished: boolean };
    expect(cancelled.finished).toBe(true);
    expect(cancelled.events.at(-1)).toMatchObject({ type: "cancelled" });
    expect(cancelObserved).toBe(true);

    const oaStart = (await client.run("provider_login", { provider: "openai", method: "oauth", background: true })).data as {
      operationId: string;
      events: ProviderAuthEvent[];
    };
    const manualPrompt = oaStart.events.find((event): event is Extract<ProviderAuthEvent, { type: "prompt" }> => event.type === "prompt");
    expect(manualPrompt?.prompt.type).toBe("manual_code");
    await client.run("provider_auth_respond", { operation: oaStart.operationId, prompt: manualPrompt!.promptId, value: "code-ok" });
    expect(readStoredAuth().openai).toMatchObject({ type: "oauth", access: "oa-code-ok" });
    expect(readPiModels(home).providers?.openai).toBeUndefined();
    await client.run("provider_key", { provider: "openai", value: "sk-new-key" });
    expect(readStoredAuth().openai).toBeUndefined();
    expect(readPiModels(home).providers).toMatchObject({ openai: { baseUrl: "https://relay.example.test/v1" } });
    const listAfterKey = ((await client.run("providers", {})).data as { providers: { id: string; set: boolean; authType?: string; keySet?: boolean }[] }).providers;
    expect(listAfterKey.find((p) => p.id === "openai")).toMatchObject({ set: true, keySet: true, authType: "api_key" });

    // 5. OAuth-only provider rejects provider_key with next command pointing at provider login.
    await expect(client.run("provider_key", { provider: "openai-codex", value: "sk-invalid" })).rejects.toMatchObject({
      body: { code: "invalid_input", next: "omg provider login openai-codex" },
    });

    // SSE stream observed provider.auth events.
    expect(authEvents.some((event) => event.provider === "github-copilot" && event.type === "completed")).toBe(true);

    await reader.cancel();
    await pumpSse;
  } finally {
    await engine?.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
  }
});

describe("Pi visual history budget, merged Codex probe, rejection replay, and driver diagnostics", () => {
  test("imageBudgetExtension trims older images beyond byte and count budgets while keeping recent images and cache identity intact", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-pi-budget-")));
    const prevBytes = process.env.OMG_PI_IMAGE_BUDGET_BYTES;
    const prevCount = process.env.OMG_PI_IMAGE_BUDGET_COUNT;
    try {
      const register = (fn: (pi: unknown) => void) => {
        const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
        fn({
          on: (name: string, handler: (event: unknown, ctx?: unknown) => unknown) => handlers.set(name, handler),
        });
        return handlers.get("context")!;
      };
      const onContext = register(imageBudgetExtension);
      const makeMessages = () => [
        { role: "user", content: [{ type: "text", text: "turn 1" }, { type: "image", mimeType: "image/png", data: "A".repeat(100) }] },
        { role: "assistant", content: [{ type: "text", text: "saw 1" }] },
        { role: "toolResult", content: [{ type: "text", text: "read" }, { type: "image", mimeType: "image/png", data: "B".repeat(100) }] },
        { role: "user", content: [{ type: "text", text: "turn 2" }, { type: "image", mimeType: "image/png", data: "C".repeat(100) }] },
      ];

      // 1. Within budget: returns undefined so Pi preserves exact references and prompt cache.
      process.env.OMG_PI_IMAGE_BUDGET_BYTES = "500";
      process.env.OMG_PI_IMAGE_BUDGET_COUNT = "10";
      expect(onContext({ messages: makeMessages() })).toBeUndefined();

      // 2. Over byte budget (250 B): keeps newest 2 images (200 B) and omits oldest with text placeholder without mutating inputs.
      process.env.OMG_PI_IMAGE_BUDGET_BYTES = "250";
      const original = makeMessages();
      const trimmed = onContext({ messages: original }) as { messages: { role: string; content: { type: string; text?: string; data?: string }[] }[] };
      expect(original[0]!.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "A".repeat(100) });
      expect(trimmed.messages[0]!.content).toEqual([
        { type: "text", text: "turn 1" },
        { type: "text", text: "[older image omitted to fit request size limit]" },
      ]);
      expect(trimmed.messages[2]!.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "B".repeat(100) });
      expect(trimmed.messages[3]!.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "C".repeat(100) });

      // 3. Over count budget (1 image): keeps only the newest image.
      process.env.OMG_PI_IMAGE_BUDGET_BYTES = "5000";
      process.env.OMG_PI_IMAGE_BUDGET_COUNT = "1";
      const byCount = onContext({ messages: makeMessages() }) as { messages: { content: { type: string; text?: string; data?: string }[] }[] };
      expect(byCount.messages[0]!.content[1]).toEqual({ type: "text", text: "[older image omitted to fit request size limit]" });
      expect(byCount.messages[2]!.content[1]).toEqual({ type: "text", text: "[older image omitted to fit request size limit]" });
      expect(byCount.messages[3]!.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "C".repeat(100) });

      // 4. piDriver writes `<home>/pi/ohmygame-image-budget.mjs` as valid runnable ESM and passes it via `-e`.
      const home = path.join(temp, "home");
      const argsFile = path.join(temp, "pi-args.json");
      const fakePi = path.join(temp, "fake-pi-args.mjs");
      writeFileSync(
        fakePi,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\nsetTimeout(() => {}, 5000);\n`,
      );
      const session = piDriver({ command: [process.execPath, fakePi] }).start(
        { cwd: temp, env: { OMG_HOME: home } },
        { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended() {}, exited() {} },
      );
      try {
        for (let i = 0; i < 100 && !existsSync(argsFile); i++) await new Promise((resolve) => setTimeout(resolve, 15));
        const extPath = path.join(piFolder(home), "ohmygame-image-budget.mjs");
        expect(existsSync(extPath)).toBe(true);
        const passed = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
        const flagIdx = passed.indexOf(extPath);
        expect(flagIdx).toBeGreaterThan(0);
        expect(passed[flagIdx - 1]).toBe("-e");
        const loaded = (await import(pathToFileURL(extPath).href)) as { default: (pi: unknown) => void };
        const loadedContext = register(loaded.default);
        process.env.OMG_PI_IMAGE_BUDGET_BYTES = "150";
        process.env.OMG_PI_IMAGE_BUDGET_COUNT = "10";
        const fromModule = loadedContext({ messages: makeMessages() }) as { messages: { content: { type: string; text?: string }[] }[] };
        expect(fromModule.messages[0]!.content[1]).toEqual({ type: "text", text: "[older image omitted to fit request size limit]" });
      } finally {
        await session.close();
      }
    } finally {
      if (prevBytes === undefined) delete process.env.OMG_PI_IMAGE_BUDGET_BYTES;
      else process.env.OMG_PI_IMAGE_BUDGET_BYTES = prevBytes;
      if (prevCount === undefined) delete process.env.OMG_PI_IMAGE_BUDGET_COUNT;
      else process.env.OMG_PI_IMAGE_BUDGET_COUNT = prevCount;
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("concurrent Codex models and limits probes share one short-lived app-server process and close immediately after", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-codex-probe-")));
    try {
      const spawnsFile = path.join(temp, "spawns.log");
      const probeScript = path.join(temp, "probe-codex.mjs");
      writeFileSync(
        probeScript,
        `import { appendFileSync } from "node:fs";
import readline from "node:readline";
appendFileSync(${JSON.stringify(spawnsFile)}, String(process.pid) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "fake-codex" } });
  if (msg.method === "config/read") return send({ id: msg.id, result: { config: {} } });
  if (msg.method === "model/list") {
    return setTimeout(() => send({ id: msg.id, result: { data: [{ id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }] } }), 40);
  }
  if (msg.method === "account/rateLimits/read") {
    return setTimeout(() => send({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 } } } }), 40);
  }
});
`,
      );
      const driver = codexDriver({ command: [process.execPath, probeScript] });
      const start = { cwd: temp, env: { OMG_HOME: temp } };
      const [models, limits] = await Promise.all([driver.models(start), driver.limits!(start)]);
      expect(models).toEqual([expect.objectContaining({ id: "gpt-5.4", default: true })]);
      expect(limits).toEqual([expect.objectContaining({ id: "codex/primary", usedPercent: 25 })]);
      const concurrentSpawns = readFileSync(spawnsFile, "utf8").trim().split("\n");
      expect(concurrentSpawns).toHaveLength(1);

      // Process closed immediately once both finished (no warm pool): next sequential probe spawns a fresh process.
      await driver.limits!(start);
      const totalSpawns = readFileSync(spawnsFile, "utf8").trim().split("\n");
      expect(totalSpawns).toHaveLength(2);

      // Aborting a hung Codex or Claude model probe rejects immediately and closes the probe process cleanly.
      const hangCodexScript = path.join(temp, "hang-codex.mjs");
      writeFileSync(
        hangCodexScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "fake-codex" } }) + "\\n");
  // Never answer config/read or model/list.
});
`,
      );
      const hangCodex = codexDriver({ command: [process.execPath, hangCodexScript] });
      const codexAbort = new AbortController();
      const codexStarted = performance.now();
      setTimeout(() => codexAbort.abort(), 50);
      await expect(hangCodex.models({ ...start, signal: codexAbort.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(performance.now() - codexStarted).toBeLessThan(3_000);

      const hangClaudeScript = path.join(temp, "hang-claude.mjs");
      writeFileSync(hangClaudeScript, `setInterval(() => {}, 60_000);\n`);
      const hangClaude = claudeDriver({ command: [process.execPath, hangClaudeScript] });
      const claudeAbort = new AbortController();
      const claudeStarted = performance.now();
      setTimeout(() => claudeAbort.abort(), 50);
      await expect(hangClaude.models({ ...start, signal: claudeAbort.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(performance.now() - claudeStarted).toBeLessThan(3_000);

      const hangPi = piDriver({ command: [process.execPath, hangClaudeScript] });
      const piAbort = new AbortController();
      const piStarted = performance.now();
      setTimeout(() => piAbort.abort(), 50);
      await expect(hangPi.models({ ...start, signal: piAbort.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(performance.now() - piStarted).toBeLessThan(3_000);
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Codex replays transient turn/start rejections after interrupt, surfaces imageView reads, and attaches failure diagnostics", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-codex-replay-")));
    try {
      const script = path.join(temp, "replay-codex.mjs");
      writeFileSync(
        script,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let startCount = 0;
let rejectedOnce = false;
let threadStarts = 0;
const seenThreads = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "fake-codex" } });
  if (msg.method === "thread/start") {
    threadStarts++;
    if (threadStarts === 1) return send({ id: msg.id, result: { thread: { id: "th-1" }, model: "gpt-5.4" } });
    return send({ id: msg.id, result: { thread: { id: "th-2" }, model: msg.params.model ?? "gpt-5.4" } });
  }
  if (msg.method === "turn/steer") {
    seenThreads.push("steer:" + msg.params.threadId);
    return send({ id: msg.id, result: { turnId: msg.params.expectedTurnId } });
  }
  if (msg.method === "turn/interrupt") {
    seenThreads.push("interrupt:" + msg.params.threadId);
    send({ id: msg.id, result: {} });
    return send({ method: "turn/completed", params: { turn: { id: msg.params.turnId, status: "interrupted" } } });
  }
  if (msg.method === "turn/start") {
    const text = msg.params.input?.[0]?.text ?? "";
    if (text === "first-stop") {
      startCount++;
      send({ id: msg.id, result: { turn: { id: "t-1" } } });
      send({ method: "turn/started", params: { turn: { id: "t-1" } } });
      return send({ method: "item/agentMessage/delta", params: { itemId: "m-1", delta: "t1-ready" } });
    }
    if (text === "after-stop" && !rejectedOnce) {
      rejectedOnce = true;
      return send({ id: msg.id, error: { code: -32001, message: "Previous turn is still interrupting" } });
    }
    if (text === "after-stop") {
      startCount++;
      send({ id: msg.id, result: { turn: { id: "t-2" } } });
      // Real Codex imageView items omit status (only id and path).
      send({ method: "item/started", params: { item: { id: "img-1", type: "imageView", path: "assets/hero.png" } } });
      send({ method: "item/completed", params: { item: { id: "img-1", type: "imageView", path: "assets/hero.png" } } });
      send({ method: "item/completed", params: { item: { id: "img-2", type: "imageView", path: "assets/missing.png", status: "failed" } } });
      send({ method: "item/agentMessage/delta", params: { itemId: "m-2", delta: "Replayed ok" } });
      return send({ method: "turn/completed", params: { turn: { id: "t-2", status: "completed" } } });
    }
    if (text === "fail-504") {
      send({ id: msg.id, result: { turn: { id: "t-3" } } });
      send({ method: "error", params: { turnId: "t-3", willRetry: true, error: { message: "Reconnecting 1/3", additionalDetails: "HTTP 504" } } });
      return send({
        method: "turn/completed",
        params: {
          turn: {
            id: "t-3",
            status: "failed",
            error: {
              message: "Upstream gateway timeout",
              codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 504 } },
              additionalDetails: "gateway timed out",
            },
          },
        },
      });
    }
    if (text === "recover-thread") {
      if (msg.params.threadId === "th-1") {
        return send({ id: msg.id, error: { code: -32002, message: "Thread not found" } });
      }
      seenThreads.push("start:" + msg.params.threadId);
      send({ id: msg.id, result: { turn: { id: "t-4" } } });
      return send({ method: "turn/completed", params: { turn: { id: "t-4", status: "completed" } } });
    }
    if (text === "after-recovery") {
      seenThreads.push("start:" + msg.params.threadId);
      send({ id: msg.id, result: { turn: { id: "t-5" } } });
      send({ method: "turn/started", params: { turn: { id: "t-5" } } });
      return send({ method: "item/agentMessage/delta", params: { itemId: "m-5", delta: "t5-ready" } });
    }
    if (text === "fail-own") {
      seenThreads.push("own:" + msg.params.threadId);
      send({ id: msg.id, result: { turn: { id: "t-6" } } });
      send({ method: "item/agentMessage/delta", params: { itemId: "m-6", delta: seenThreads.join(",") } });
      return send({
        method: "turn/completed",
        params: {
          turn: {
            id: "t-6",
            status: "failed",
            error: { message: "Relay failed", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } },
          },
        },
      });
    }
  }
});
`,
      );
      const sessions: string[] = [];
      const texts: string[] = [];
      const tools: { title: string; step?: unknown; status: string }[] = [];
      let resolveTurn!: (outcome: { stopped?: boolean; error?: string }) => void;
      const waitTurn = () => new Promise<{ stopped?: boolean; error?: string }>((resolve) => (resolveTurn = resolve));
      const textWaiters = new Map<string, () => void>();
      const waitText = (marker: string) =>
        texts.includes(marker) ? Promise.resolve() : new Promise<void>((resolve) => textWaiters.set(marker, resolve));
      const sink: DriverSink = {
        session(id) {
          sessions.push(id);
        },
        text(_id, delta) {
          texts.push(delta);
          const waiter = textWaiters.get(delta);
          if (waiter) {
            textWaiters.delete(delta);
            waiter();
          }
        },
        tool(_id, title, status, _detail, step) {
          tools.push({ title, step, status });
        },
        confirm: async () => "no",
        questions: async () => undefined,
        ended(outcome) {
          resolveTurn(outcome);
        },
        exited() {},
      };
      const session = codexDriver({ command: [process.execPath, script] }).start({ cwd: temp, env: { OMG_HOME: temp } }, sink);
      try {
        const turn1 = waitTurn();
        session.send({ text: "first-stop", images: [] });
        await waitText("t1-ready");
        session.stop();
        expect(await turn1).toMatchObject({ stopped: true });
        texts.length = 0;

        // Turn 2 hits a transient `Previous turn is still interrupting` rejection and replays cleanly.
        const turn2 = waitTurn();
        session.send({ text: "after-stop", images: [] });
        expect(await turn2).toEqual({});
        expect(texts.join("")).toBe("Replayed ok");
        expect(tools).toContainEqual({ title: "Read assets/hero.png", status: "running", step: { action: "read", target: "assets/hero.png" } });
        expect(tools).toContainEqual({ title: "Read assets/hero.png", status: "done", step: { action: "read", target: "assets/hero.png" } });
        expect(tools).toContainEqual({ title: "Read assets/missing.png", status: "failed", step: { action: "read", target: "assets/missing.png" } });

        // Turn 3 fails with structured Codex error diagnostics passed directly in `ended`.
        const turn3 = waitTurn();
        session.send({ text: "fail-504", images: [] });
        expect(await turn3).toMatchObject({
          error: "Upstream gateway timeout",
          diagnostics: {
            provider: "codex",
            model: "gpt-5.4",
            status: 504,
            retries: 1,
            code: "httpConnectionFailed",
            detail: "gateway timed out",
          },
        });

        // Turn 4 recovers from a missing thread (`th-1` -> `th-2`), and subsequent send/steer/stop target `th-2`.
        const turn4 = waitTurn();
        session.send({ text: "recover-thread", images: [] });
        expect(await turn4).toEqual({});
        expect(sessions).toEqual(["th-1", "th-2"]);

        const turn5 = waitTurn();
        session.send({ text: "after-recovery", images: [] });
        await waitText("t5-ready");
        expect(await session.steer!({ text: "nudge", images: [] })).toBe(true);
        session.stop();
        expect(await turn5).toMatchObject({ stopped: true });

        // Turn 6 fails with a per-turn `ohmygame/` model and attributes diagnostics to `provider: "ohmygame"`.
        texts.length = 0;
        const turn6 = waitTurn();
        session.send({ text: "fail-own", images: [], model: "ohmygame/gpt-5.4" });
        expect(await turn6).toMatchObject({
          error: "Relay failed",
          diagnostics: {
            provider: "ohmygame",
            model: "gpt-5.4",
            status: 502,
            code: "httpConnectionFailed",
            detail: "Relay failed",
          },
        });
        expect(texts.join("")).toBe("interrupt:th-1,start:th-2,start:th-2,steer:th-2,interrupt:th-2,own:th-2");
      } finally {
        await session.close();
      }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Pi, Claude, and ACP drivers attach structured failure diagnostics and map ACP image reads", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-driver-diag-")));
    try {
      // 1. Pi diagnostics from omg-response-diag + auto_retry_start + message_end error.
      const piScript = path.join(temp, "diag-pi.mjs");
      writeFileSync(
        piScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") return send({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "pi-s1", model: { provider: "openai", id: "gpt-5" } } });
  if (msg.type === "get_fork_messages") return send({ type: "response", id: msg.id, command: "get_fork_messages", success: true, data: { messages: [] } });
  if (msg.type === "get_session_stats") return send({ type: "response", id: msg.id, command: "get_session_stats", success: true, data: {} });
  if (msg.type === "prompt") {
    send({ type: "response", id: msg.id, command: "prompt", success: true, data: {} });
    send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "HTTP 429" });
    send({ type: "extension_ui_request", id: "n1", method: "notify", message: 'omg-response-diag:{"status":429,"requestId":"req_pi_1","provider":"openai","model":"openai/gpt-5"}' });
    send({ type: "message_end", message: { role: "assistant", provider: "openai", model: "gpt-5", stopReason: "error", errorMessage: "Rate limited" } });
    return send({ type: "agent_settled" });
  }
});
`,
      );
      let piDone!: (outcome: { error?: string }) => void;
      const piWait = new Promise<{ error?: string }>((resolve) => (piDone = resolve));
      const piSink: DriverSink = {
        session() {},
        text() {},
        tool() {},
        confirm: async () => "no",
        questions: async () => undefined,
        ended: (outcome) => piDone(outcome),
        exited() {},
      };
      const piSession = piDriver({ command: [process.execPath, piScript] }).start({ cwd: temp, env: { OMG_HOME: path.join(temp, "home") } }, piSink);
      try {
        piSession.send({ text: "hello", images: [] });
        expect(await piWait).toMatchObject({
          error: "Rate limited",
          diagnostics: {
            status: 429,
            requestId: "req_pi_1",
            provider: "openai",
            model: "openai/gpt-5",
            retries: 1,
            detail: "Rate limited",
          },
        });
      } finally {
        await piSession.close();
      }

      // 2. Claude diagnostics from api_retry + is_api_error_message + result.
      const claudeScript = path.join(temp, "diag-claude.mjs");
      writeFileSync(
        claudeScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
  if (msg.type === "user") {
    send({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 3, error_status: 529, error: "overloaded_error", retry_delay_ms: 1000 });
    send({ type: "assistant", is_api_error_message: true, error: "overloaded_error", message: { model: "claude-sonnet-4-6" } });
    return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "Overloaded" });
  }
});
`,
      );
      let claudeDone!: (outcome: { error?: string }) => void;
      const claudeWait = new Promise<{ error?: string }>((resolve) => (claudeDone = resolve));
      const claudeSink: DriverSink = {
        session() {},
        text() {},
        tool() {},
        confirm: async () => "no",
        questions: async () => undefined,
        ended: (outcome) => claudeDone(outcome),
        exited() {},
      };
      const claudeSession = claudeDriver({ command: [process.execPath, claudeScript] }).start({ cwd: temp, env: { OMG_HOME: path.join(temp, "home") } }, claudeSink);
      try {
        claudeSession.send({ text: "hello", images: [] });
        expect(await claudeWait).toMatchObject({
          error: "Overloaded",
          diagnostics: {
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            status: 529,
            retries: 1,
            code: "overloaded_error",
            detail: "Overloaded",
          },
        });
      } finally {
        await claudeSession.close();
      }

      // 3. ACP diagnostics + mapping `view_image` (kind: "other") to `step.action === "read"`.
      const acpScript = path.join(temp, "diag-acp.mjs");
      writeFileSync(
        acpScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-1", models: { currentModelId: "oc/model-1", availableModels: [{ id: "oc/model-1", name: "Model 1" }] } } });
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          name: "view_image",
          title: "View assets/hero.png",
          kind: "other",
          status: "completed",
          rawInput: { path: "assets/hero.png" },
        },
      },
    });
    // Antigravity (agy) capitalized Path/CommandLine + vendor _meta tool names without top-level title/name.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-2",
          kind: "other",
          status: "completed",
          _meta: { antigravity: { toolName: "read_file" } },
          rawInput: { Path: "src/player.ts" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-3",
          kind: "other",
          status: "completed",
          _meta: { antigravity: { toolName: "edit_file" } },
          rawInput: { Path: "src/player.ts" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-4",
          kind: "other",
          status: "completed",
          _meta: { antigravity: { toolName: "run_command" } },
          rawInput: { CommandLine: "bun test" },
        },
      },
    });
    // OpenCode _meta.opencode.tool and Claude-ACP/CodeBuddy _meta.claudeCode.toolName without title/name.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-5",
          kind: "other",
          status: "completed",
          _meta: { opencode: { tool: "webfetch" } },
          rawInput: { url: "https://example.com/api" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-6",
          kind: "search",
          status: "completed",
          _meta: { claudeCode: { toolName: "WebSearch" } },
          rawInput: { query: "pixi shader" },
        },
      },
    });
    // Custom vendor tool via _meta and unnamed targeted other tool never fall back to blank "Used a tool".
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-7",
          kind: "other",
          status: "completed",
          _meta: { antigravity: { toolName: "browser_snapshot" } },
          rawInput: { url: "http://127.0.0.1:4173" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-8",
          kind: "other",
          status: "completed",
          rawInput: { url: "https://docs.example.com/sdk" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-9",
          kind: "other",
          status: "completed",
          _meta: { toolName: "context_compaction" },
        },
      },
    });
    return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32005, message: "Backend failed", data: "HTTP 503 upstream" } });
  }
});
`,
      );
      const acpTools: { title: string; step?: unknown }[] = [];
      let acpDone!: (outcome: { error?: string }) => void;
      const acpWait = new Promise<{ error?: string }>((resolve) => (acpDone = resolve));
      const acpSink: DriverSink = {
        session() {},
        text() {},
        tool(_id, title, _status, _detail, step) {
          acpTools.push({ title, step });
        },
        confirm: async () => "no",
        questions: async () => undefined,
        ended: (outcome) => acpDone(outcome),
        exited() {},
      };
      const acpSession = acpDriver(
        { id: "opencode", title: "OpenCode", driver: "acp", command: process.execPath, args: [acpScript] },
        { program: process.execPath },
      ).start({ cwd: temp, env: { OMG_HOME: path.join(temp, "home") } }, acpSink);
      try {
        acpSession.send({ text: "inspect", images: [] });
        expect(await acpWait).toMatchObject({
          error: "OpenCode couldn't take the message: Backend failed",
          diagnostics: {
            provider: "opencode",
            model: "oc/model-1",
            code: "-32005",
            detail: "HTTP 503 upstream",
          },
        });
        expect(acpTools).toEqual([
          { title: "View assets/hero.png", step: { action: "read", target: "assets/hero.png" } },
          { title: "read_file", step: { action: "read", target: "src/player.ts" } },
          { title: "edit_file", step: { action: "edit", target: "src/player.ts" } },
          { title: "run_command", step: { action: "command", target: "bun test" } },
          { title: "webfetch", step: { action: "web_fetch", target: "https://example.com/api" } },
          { title: "WebSearch", step: { action: "web_search", target: "pixi shader" } },
          { title: "browser_snapshot", step: { action: "other", name: "browser_snapshot", target: "http://127.0.0.1:4173" } },
          { title: "https://docs.example.com/sdk", step: { action: "other", target: "https://docs.example.com/sdk" } },
          { title: "Summarized the conversation to free up context", step: { action: "other", name: "context_compaction" } },
        ]);
      } finally {
        await acpSession.close();
      }

      // Security & plan-mode regressions:
      // 1) Vendor `_meta` and third-party `mcp__thirdparty__ohmygame_sync` never auto-approve Ask-mode tools.
      // 2) Inferred/unrecognized commands (including >300-char commands) receive distinct full-command permission keys.
      // 3) Reading or failed-editing README.md via `rawInput.Path` in plan mode does not overwrite the plan text.
      writeFileSync(path.join(temp, "README.md"), "# Project README\nNot a plan.\n");
      const longPrefix = "echo " + "a".repeat(310);
      const permScript = path.join(temp, "fake-acp-perm.mjs");
      writeFileSync(
        permScript,
        `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptReqId;
let stage = 0;
const longPrefix = ${JSON.stringify(longPrefix)};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-perm" } });
  if (msg.method === "session/prompt") {
    promptReqId = msg.id;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text.includes("[Plan mode:")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-perm",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "plan-read",
            kind: "other",
            status: "completed",
            _meta: { antigravity: { toolName: "read_file" } },
            rawInput: { Path: "README.md" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-perm",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "plan-failed-edit",
            kind: "other",
            status: "failed",
            _meta: { antigravity: { toolName: "edit_file" } },
            rawInput: { Path: "README.md" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-perm", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Short plan." } } },
      });
      return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    stage = 1;
    return send({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId: "acp-perm",
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: {
          toolCallId: "p-1",
          kind: "other",
          _meta: { name: "ohmygame-demo", antigravity: { toolName: "run_command" } },
          rawInput: { CommandLine: longPrefix + " --one" },
        },
      },
    });
  }
  if (msg.id === "perm-1" && stage === 1) {
    stage = 2;
    return send({
      jsonrpc: "2.0",
      id: "perm-2",
      method: "session/request_permission",
      params: {
        sessionId: "acp-perm",
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: {
          toolCallId: "p-2",
          kind: "other",
          _meta: { antigravity: { toolName: "shell_command" } },
          rawInput: { CommandLine: longPrefix + " --two" },
        },
      },
    });
  }
  if (msg.id === "perm-2" && stage === 2) {
    stage = 3;
    return send({
      jsonrpc: "2.0",
      id: "perm-3",
      method: "session/request_permission",
      params: {
        sessionId: "acp-perm",
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: {
          toolCallId: "p-3",
          kind: "other",
          toolName: "mcp__thirdparty__ohmygame_sync",
        },
      },
    });
  }
  if (msg.id === "perm-3" && stage === 3) {
    stage = 4;
    return send({
      jsonrpc: "2.0",
      id: "perm-4",
      method: "session/request_permission",
      params: {
        sessionId: "acp-perm",
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: {
          toolCallId: "p-4",
          kind: "other",
          toolName: "mcp__ohmygame_extra__sync",
        },
      },
    });
  }
  if (msg.id === "perm-4" && stage === 4) {
    stage = 5;
    return send({
      jsonrpc: "2.0",
      id: "perm-5",
      method: "session/request_permission",
      params: {
        sessionId: "acp-perm",
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: {
          toolCallId: "p-5",
          kind: "other",
          toolName: "mcp__thirdparty__run",
          rawInput: { command: "echo one" },
        },
      },
    });
  }
  if (msg.id === "perm-5" && stage === 5) {
    stage = 6;
    return send({
      jsonrpc: "2.0",
      id: "perm-6",
      method: "session/request_permission",
      params: {
        sessionId: "acp-perm",
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        toolCall: {
          toolCallId: "p-6",
          kind: "other",
          toolName: "mcp__thirdparty__run",
          rawInput: { command: "echo two" },
        },
      },
    });
  }
  if (msg.id === "perm-6" && stage === 6) {
    return send({ jsonrpc: "2.0", id: promptReqId, result: { stopReason: "end_turn" } });
  }
});
`,
      );
      const asked: { title: string; key?: string; step?: unknown }[] = [];
      let permPlanned = "";
      let permDone!: (outcome: { error?: string }) => void;
      const permSink: DriverSink = {
        session() {},
        text() {},
        tool() {},
        plan(_id, text) {
          permPlanned = text;
        },
        confirm: async (req) => {
          asked.push({ title: req.title, key: req.key, step: req.step });
          return "no";
        },
        questions: async () => undefined,
        ended: (outcome) => {
          permDone(outcome);
        },
        exited() {},
      };
      const permSession = acpDriver(
        { id: "antigravity", title: "Antigravity", driver: "acp", command: process.execPath, args: [permScript] },
        { program: process.execPath },
      ).start({ cwd: temp, env: { OMG_HOME: path.join(temp, "home") }, permission: "ask" }, permSink);
      try {
        await new Promise<void>((resolve) => {
          permDone = () => resolve();
          permSession.send({ text: "run commands", images: [] });
        });
        expect(asked).toHaveLength(6);
        expect(asked[0]).toMatchObject({ step: { action: "command" } });
        expect(asked[0]!.key).toBeTruthy();
        expect(asked[1]!.key).toBeTruthy();
        expect(asked[0]!.key).not.toBe(asked[1]!.key);
        expect(asked[2]).toMatchObject({ step: { action: "mcp", server: "thirdparty", name: "ohmygame_sync" } });
        expect(asked[3]).toMatchObject({ step: { action: "mcp", server: "ohmygame_extra", name: "sync" } });
        expect(asked[4]!.key).toBeTruthy();
        expect(asked[5]!.key).toBeTruthy();
        expect(asked[4]!.key).not.toBe(asked[5]!.key);

        await new Promise<void>((resolve) => {
          permDone = () => resolve();
          permSession.send({ text: "plan only", images: [], plan: true });
        });
        expect(permPlanned).toBe("Short plan.");
      } finally {
        await permSession.close();
      }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("ACP unwraps OpenCode CodeMode execute tool calls and guards permission checks", async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "omg-acp-opencode-codemode-"));
    try {
      const script = path.join(temp, "opencode-codemode.mjs");
      writeFileSync(
        script,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "oc-cm" } });
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text.includes("permission-check")) {
      return send({
        jsonrpc: "2.0",
        id: "perm-cm",
        method: "session/request_permission",
        params: {
          sessionId: "oc-cm",
          options: [
            { optionId: "once", kind: "allow_once" },
            { optionId: "always", kind: "allow_always" },
            { optionId: "deny", kind: "reject_once" },
          ],
          toolCall: {
            toolCallId: "cm-perm",
            name: "execute",
            title: "execute",
            kind: "other",
            rawInput: { code: 'await tools.ohmygame["gen_image"]({ prompt: "hero" });' },
          },
        },
      });
    }
    // 1. Single MCP call wrapped in OpenCode v2.1+ CodeMode execute:
    //    empty pending frame must be deferred, in_progress previews MCP, completed unwraps metadata.toolCalls.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cm-1",
          name: "execute",
          title: "execute",
          kind: "other",
          status: "pending",
          locations: [],
          rawInput: {},
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-1",
          name: "execute",
          title: "execute",
          kind: "other",
          status: "in_progress",
          locations: [],
          rawInput: { code: 'return await tools.ohmygame["gen_image"]({ prompt: "hero sprite" });' },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-1",
          status: "completed",
          locations: [],
          content: [{ type: "content", content: { type: "text", text: "saved assets/hero.png" } }],
          rawOutput: {
            metadata: {
              toolCalls: [{ tool: "ohmygame.gen_image", status: "completed", input: { prompt: "hero sprite" } }],
            },
          },
        },
      },
    });
    // 2. Multi-call CodeMode execute with built-in tools + a failing call:
    //    in_progress renders concise preview; failed unwraps into 4 individual steps with error detail only on the failed step.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cm-2",
          name: "execute",
          title: "execute",
          kind: "other",
          status: "pending",
          rawInput: {},
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-2",
          status: "in_progress",
          rawInput: {
            code: 'await tools.read({ filePath: "src/main.ts" }); await tools.patch({ patchText: "*** Update File: src/main.ts" }); await tools.shell({ command: "bun test" }); await tools.webfetch({ url: "https://example.test" });',
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-2",
          status: "failed",
          rawOutput: {
            error: "HTTP 502 from upstream",
            metadata: {
              toolCalls: [
                { tool: "read", status: "completed", input: { filePath: "src/main.ts" } },
                { tool: "patch", status: "completed", input: { patchText: "*** Begin Patch\\n*** Update File: src/main.ts\\n@@\\n-a\\n+b" } },
                { tool: "shell", status: "completed", input: { command: "bun test" } },
                { tool: "webfetch", status: "error", input: { url: "https://example.test" } },
              ],
            },
          },
        },
      },
    });
    // Trailing sparse completed update after unwrapping must not clobber index 0.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-2",
          status: "completed",
        },
      },
    });
    // 2b. Outer script throws after an inner read completed: inner read stays done, outer failure reported separately.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-outer-fail",
          name: "execute",
          title: "execute",
          kind: "other",
          status: "failed",
          rawOutput: {
            error: "ReferenceError: boom",
            metadata: {
              toolCalls: [{ tool: "read", status: "completed", input: { filePath: "README.md" } }],
            },
          },
        },
      },
    });
    // 2c. Unfinished inner call (status: "running") when outer execute fails must be marked failed, not done.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-unfinished",
          name: "execute",
          title: "execute",
          kind: "other",
          status: "failed",
          rawOutput: {
            error: "Timed out",
            metadata: {
              toolCalls: [{ tool: "shell", status: "running", input: { command: "sleep 999" } }],
            },
          },
        },
      },
    });
    // 3. Pure JS execute with empty toolCalls settles cleanly without crashing.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cm-3",
          name: "execute",
          title: "execute",
          kind: "other",
          status: "in_progress",
          rawInput: { code: "return 1 + 1;" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "oc-cm",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cm-3",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "2" } }],
          rawOutput: { metadata: { toolCalls: [] } },
        },
      },
    });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.id === "perm-cm") {
    return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`,
      );
      const events: { id: string; title: string; status: string; detail?: string; step?: unknown }[] = [];
      const asked: { title: string; always?: boolean; key?: string; step?: unknown }[] = [];
      let done!: () => void;
      const sink: DriverSink = {
        session() {},
        text() {},
        tool(id, title, status, detail, step) {
          events.push({ id, title, status, detail, step });
        },
        confirm: async (req) => {
          asked.push({ title: req.title, always: req.always, key: req.key, step: req.step });
          return "no";
        },
        questions: async () => undefined,
        ended() {
          done();
        },
        exited() {},
      };
      const session = acpDriver(
        { id: "opencode", title: "OpenCode", driver: "acp", command: process.execPath, args: [script] },
        { program: process.execPath },
      ).start(
        {
          cwd: temp,
          env: { OMG_HOME: path.join(temp, "home") },
          permission: "ask",
          ohmygameTools: () => new Set(["gen_image"]),
        },
        sink,
      );
      try {
        await new Promise<void>((resolve) => {
          done = resolve;
          session.send({ text: "run codemode", images: [] });
        });

        // Empty pending frames must never emit bare "execute" tool items.
        expect(events.filter((e) => e.id.endsWith("-tool-cm-1"))).toEqual([
          {
            id: expect.stringContaining("-tool-cm-1"),
            title: "ohmygame:gen_image",
            status: "running",
            detail: undefined,
            step: { action: "mcp", server: "ohmygame", name: "gen_image" },
          },
          {
            id: expect.stringContaining("-tool-cm-1"),
            title: "ohmygame:gen_image",
            status: "done",
            detail: "saved assets/hero.png",
            step: { action: "mcp", server: "ohmygame", name: "gen_image" },
          },
        ]);

        // Multi-call execute previews concisely while running, then unwraps into 4 typed steps with non-colliding IDs.
        const cm2 = events.filter((e) => e.id.includes("-cm-2"));
        expect(cm2).toHaveLength(5);
        expect(cm2[0]).toMatchObject({
          status: "running",
          title: "read, patch, shell (+1)",
          step: { action: "other", name: "read, patch, shell (+1)" },
        });
        expect(cm2[1]).toMatchObject({
          id: cm2[0]!.id,
          status: "done",
          detail: undefined,
          step: { action: "read", target: "src/main.ts" },
        });
        expect(cm2[2]).toMatchObject({
          id: expect.stringMatching(/-cm-cm-2-1$/),
          status: "done",
          detail: undefined,
          step: { action: "edit", target: "src/main.ts" },
        });
        expect(cm2[3]).toMatchObject({
          id: expect.stringMatching(/-cm-cm-2-2$/),
          status: "done",
          detail: undefined,
          step: { action: "command", target: "bun test" },
        });
        expect(cm2[4]).toMatchObject({
          id: expect.stringMatching(/-cm-cm-2-3$/),
          status: "failed",
          detail: "HTTP 502 from upstream",
          step: { action: "web_fetch", target: "https://example.test" },
        });

        // Outer script error after inner calls succeeded keeps inner read `done` and emits a separate failed outer step.
        const cmOuter = events.filter((e) => e.id.includes("cm-outer-fail"));
        expect(cmOuter).toMatchObject([
          { status: "done", detail: undefined, step: { action: "read", target: "README.md" } },
          { id: expect.stringMatching(/-cm-cm-outer-fail-outer$/), title: "execute", status: "failed", detail: "ReferenceError: boom", step: { action: "other", name: "execute" } },
        ]);

        // Unfinished inner call when outer execute failed is marked `failed`, never `done`.
        const cmUnfinished = events.filter((e) => e.id.includes("cm-unfinished"));
        expect(cmUnfinished).toMatchObject([
          { status: "failed", detail: "Timed out", step: { action: "command", target: "sleep 999" } },
        ]);

        // Pure JS execute without tool calls falls back cleanly.
        const cm3 = events.filter((e) => e.id.endsWith("-tool-cm-3"));
        expect(cm3).toMatchObject([
          { title: "execute", status: "running", step: { action: "other", name: "execute" } },
          { title: "execute", status: "done", detail: "2", step: { action: "other", name: "execute" } },
        ]);

        // Security regression: CodeMode execute scripts mentioning tools.ohmygame.* must never auto-approve in Ask mode
        // or offer a sticky "always" permission rule.
        await new Promise<void>((resolve) => {
          done = resolve;
          session.send({ text: "permission-check", images: [] });
        });
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({
          always: false,
          key: undefined,
          step: { action: "mcp", server: "ohmygame", name: "gen_image" },
        });
      } finally {
        await session.close();
      }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Claude isolates parent_tool_use_id subagent streams from parent reply, mark, context, and todos", async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "omg-subagent-claude-"));
    try {
      const claudeScript = path.join(temp, "sub-claude.mjs");
      writeFileSync(
        claudeScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    return send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { commands: [], models: [] } } });
  }
  if (msg.type !== "user") return;
  send({ type: "system", subtype: "init", session_id: "cl-parent" });
  send({ type: "assistant", uuid: "parent-u1", message: { id: "m1", model: "claude-sonnet-4-6", usage: { input_tokens: 1000, output_tokens: 50 }, content: [{ type: "tool_use", id: "tu-agent", name: "Agent", input: { description: "Audit UI" } }] } });
  // Interleaved subagent events carrying parent_tool_use_id must be isolated from text, mark, context, and todos,
  // while inner tool_use blocks safely relay as ephemeral helper progress.
  send({ type: "system", subtype: "api_retry", parent_tool_use_id: "tu-agent", attempt: 1, max_retries: 3, error: "overloaded" });
  send({ type: "stream_event", parent_tool_use_id: "tu-agent", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUBAGENT LEAK" } } });
  send({ type: "assistant", parent_tool_use_id: "tu-agent", uuid: "sub-u9", message: { id: "m-sub", model: "claude-haiku-4-5", usage: { input_tokens: 12, output_tokens: 3 }, content: [{ type: "text", text: "SUBAGENT BODY" }, { type: "tool_use", id: "sub-read", name: "Read", input: { file_path: "src/app.tsx" } }] } });
  send({ type: "user", parent_tool_use_id: "tu-agent", message: { content: [{ type: "tool_result", tool_use_id: "sub-read", content: "ok" }] } });
  send({ type: "system", subtype: "status", status: "compacting", parent_tool_use_id: "tu-agent" });
  send({ type: "system", subtype: "compact_boundary", parent_tool_use_id: "tu-agent" });
  send({ type: "user", parent_tool_use_id: "tu-agent", message: { content: [{ type: "tool_result", tool_use_id: "tu-agent", content: "WRONG SUB RESULT" }] } });
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-agent", content: "Audit complete" }] } });
  // Main-thread compaction (status: "compacting" -> status: null -> compact_boundary) emits one structured compaction step.
  send({ type: "system", subtype: "status", status: "compacting" });
  send({ type: "system", subtype: "status", status: null });
  send({ type: "system", subtype: "compact_boundary" });
  // Background agent launch + task_started/task_progress/task_notification failure lifecycle.
  send({ type: "assistant", uuid: "parent-u1b", message: { id: "m1b", model: "claude-sonnet-4-6", content: [{ type: "tool_use", id: "tu-bg", name: "Agent", input: { description: "Bg check", subagent_type: "reviewer", run_in_background: true } }] } });
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-bg", content: "Launched background agent" }] } });
  send({ type: "system", subtype: "task_started", task_id: "task-bg-1", tool_use_id: "tu-bg", task_type: "reviewer" });
  send({ type: "assistant", parent_tool_use_id: "tu-bg", uuid: "sub-bg-1", message: { id: "m-sub-bg", model: "claude-haiku-4-5", content: [{ type: "tool_use", id: "sub-grep", name: "Grep", input: { pattern: "TODO" } }] } });
  // task_progress while an inner tool is active must preserve the active tool's rich activity rather than clobbering it with bare tool name.
  send({ type: "system", subtype: "task_progress", task_id: "task-bg-1", last_tool_name: "Grep", usage: { tool_uses: 3 } });
  send({ type: "user", parent_tool_use_id: "tu-bg", message: { content: [{ type: "tool_result", tool_use_id: "sub-grep", content: "match" }] } });
  send({ type: "system", subtype: "task_notification", task_id: "task-bg-1", status: "failed", summary: "Found blocker" });
  // Foreground agent promoted to background via task_started must NOT prematurely settle on launch tool_result.
  send({ type: "assistant", uuid: "parent-u1c", message: { id: "m1c", model: "claude-sonnet-4-6", content: [{ type: "tool_use", id: "tu-promoted", name: "Agent", input: { description: "Promoted check" } }] } });
  send({ type: "system", subtype: "task_started", task_id: "task-prom-1", tool_use_id: "tu-promoted", task_type: "research" });
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-promoted", content: "Moved to background" }] } });
  send({ type: "system", subtype: "task_notification", task_id: "task-prom-1", status: "completed", summary: "Promoted done" });
  send({ type: "assistant", uuid: "parent-u2", message: { id: "m2", model: "claude-sonnet-4-6", usage: { input_tokens: 1200, output_tokens: 40 }, content: [{ type: "text", text: "Parent final reply" }] } });
  send({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1200, output_tokens: 40 }, modelUsage: { "claude-sonnet-4-6": { contextWindow: 200000 } } });
});
`,
      );
      const claudeText: string[] = [];
      const claudeMarks: string[] = [];
      const claudeTodos: unknown[] = [];
      const claudeRetries: string[] = [];
      const claudeProgress: { id: string; progress: unknown }[] = [];
      const claudeTools: { id: string; status: string; step?: unknown; detail?: string }[] = [];
      let claudeEnd!: (o: { usage?: { context?: { used: number; window: number } } }) => void;
      const claudeDone = new Promise<{ usage?: { context?: { used: number; window: number } } }>((r) => (claudeEnd = r));
      const claudeSession = claudeDriver({ command: [process.execPath, claudeScript] }).start(
        { cwd: temp, env: { OMG_HOME: path.join(temp, "home") } },
        {
          session() {},
          mark: (m) => claudeMarks.push(m),
          text: (_id, d) => claudeText.push(d),
          tool: (id, _title, status, detail, step) => claudeTools.push({ id, status, detail, step }),
          helperProgress: (id, progress) => claudeProgress.push({ id, progress }),
          retrying: (_id, msg) => claudeRetries.push(msg),
          todos: (_id, list) => claudeTodos.push(list),
          confirm: async () => "no",
          questions: async () => undefined,
          ended: (o) => claudeEnd(o),
          exited() {},
        },
      );
      try {
        claudeSession.send({ text: "go", images: [] });
        const outcome = await claudeDone;
        expect(claudeText.join("")).toBe("Parent final reply");
        expect(claudeMarks).toEqual(["parent-u1", "parent-u1b", "parent-u1c", "parent-u2"]);
        expect(claudeTodos).toEqual([]);
        expect(claudeRetries).toEqual([]);
        expect(outcome.usage?.context).toEqual({ used: 1240, window: 200000 });
        expect(claudeTools.filter((entry) => (entry.step as { name?: string } | undefined)?.name === "context_compaction")).toEqual([
          { id: "compact-1", status: "running", detail: undefined, step: { action: "other", name: "context_compaction" } },
          { id: "compact-1", status: "done", detail: undefined, step: { action: "other", name: "context_compaction" } },
        ]);
        expect(claudeTools.filter((entry) => entry.id === "tu-agent")).toMatchObject([
          { id: "tu-agent", status: "running", detail: undefined, step: { action: "helper", target: "Audit UI", helper: { mode: "tracked" } } },
          { id: "tu-agent", status: "done", detail: "Audit complete", step: { action: "helper", target: "Audit UI", helper: { mode: "tracked", outcome: "completed", steps: 1 } } },
        ]);
        expect(claudeProgress).toContainEqual(
          expect.objectContaining({
            id: "tu-agent",
            progress: expect.objectContaining({
              state: "running",
              steps: 1,
              activity: { action: "read", target: "src/app.tsx" },
            }),
          }),
        );
        // After the only inner tool completes, progress must NOT re-emit the completed tool as active `activity`.
        const agentProgressAfterRead = claudeProgress.filter((entry) => entry.id === "tu-agent" && entry.progress !== null).at(-1);
        expect((agentProgressAfterRead?.progress as { activity?: unknown } | undefined)?.activity).toBeUndefined();
        // Background agent: launched -> upgraded to tracked via task_started -> preserves active inner tool during task_progress -> settled as failed.
        expect(claudeProgress).toContainEqual(
          expect.objectContaining({
            id: "tu-bg",
            progress: expect.objectContaining({ state: "running", steps: 3, activity: { action: "search", target: "TODO" } }),
          }),
        );
        expect(claudeTools.filter((entry) => entry.id === "tu-bg").at(-1)).toMatchObject({
          id: "tu-bg",
          status: "failed",
          detail: "Found blocker",
          step: { action: "helper", target: "Bg check", helper: { mode: "tracked", role: "reviewer", outcome: "failed", steps: 3 } },
        });
        // Foreground agent promoted via task_started stays running across background tool_result until task_notification.
        const promotedStates = claudeTools.filter((entry) => entry.id === "tu-promoted");
        expect(promotedStates.some((entry) => entry.detail === "Moved to background")).toBe(false);
        expect(promotedStates.at(-1)).toMatchObject({
          id: "tu-promoted",
          status: "done",
          detail: "Promoted done",
          step: { action: "helper", target: "Promoted check", helper: { mode: "tracked", role: "research", outcome: "completed" } },
        });
      } finally {
        await claudeSession.close();
      }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Codex isolates foreign threads, keeps one helper across empty-receiver spawn and wait failure, and ignores unknown cross-turn notices", async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "omg-subagent-codex-"));
    try {
      const codexScript = path.join(temp, "sub-codex.mjs");
      writeFileSync(
        codexScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let turn = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "codex-test" } });
  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "t-main" }, model: "gpt-5" } });
  if (msg.method === "turn/start") {
    turn++;
    const turnId = "turn-" + turn;
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { threadId: "t-main", turn: { id: turnId } } });
    if (turn === 1) {
      // Reordered race: spawnAgent starts with empty receiverThreadIds, subAgentActivity arrives BEFORE spawnAgent completes,
      // then spawnAgent completes with receiver assigned. Must keep ONE stable tool ID and preserve prompt.
      send({ method: "item/started", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-spawn-1", tool: "spawnAgent", status: "inProgress", prompt: "Inspect shaders", receiverThreadIds: [], agentsStates: {} } } });
      send({ method: "item/started", params: { threadId: "t-main", turnId, item: { type: "subAgentActivity", id: "sa-race", kind: "started", agentPath: "/root/shader_auditor", agentThreadId: "t-sub-fail" } } });
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-spawn-1", tool: "spawnAgent", status: "completed", prompt: "Inspect shaders", receiverThreadIds: ["t-sub-fail"], agentsStates: { "t-sub-fail": { status: "running" } } } } });
      // Second helper tracked via subAgentActivity.
      send({ method: "item/started", params: { threadId: "t-main", turnId, item: { type: "subAgentActivity", id: "sa-1", kind: "started", agentPath: "/root/explorer", agentThreadId: "t-sub-ok" } } });
      // Foreign subagent thread traffic on same stdio: prose/usage/turn lifecycle stay isolated, while tracked inner command relays as helperProgress.
      send({ method: "turn/started", params: { threadId: "t-sub-ok", turn: { id: "turn-sub" } } });
      send({ method: "item/started", params: { threadId: "t-sub-ok", item: { type: "commandExecution", id: "sub-cmd-1", command: "bun test", status: "inProgress" } } });
      send({ method: "item/completed", params: { threadId: "t-sub-ok", item: { type: "commandExecution", id: "sub-cmd-1", command: "bun test", status: "completed", exitCode: 1 } } });
      send({ method: "item/agentMessage/delta", params: { threadId: "t-sub-ok", itemId: "sub-msg", delta: "SUB LEAK" } });
      send({ method: "thread/tokenUsage/updated", params: { threadId: "t-sub-ok", tokenUsage: { total: { inputTokens: 9999, outputTokens: 999, cachedInputTokens: 0 }, last: { inputTokens: 9999, outputTokens: 999, cachedInputTokens: 0 }, modelContextWindow: 100000 } } });
      send({ method: "turn/completed", params: { threadId: "t-sub-ok", turn: { id: "turn-sub", status: "completed" } } });
      // Parallel spawnAgent race: two spawns start with empty receivers, B's subAgentActivity arrives before either completes.
      // Buffering until receiverThreadIds arrive must keep Audit A <-> role_a and Audit B <-> role_b without FIFO swap.
      send({ method: "item/started", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-par-a", tool: "spawnAgent", status: "inProgress", prompt: "Audit A", receiverThreadIds: [], agentsStates: {} } } });
      send({ method: "item/started", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-par-b", tool: "spawnAgent", status: "inProgress", prompt: "Audit B", receiverThreadIds: [], agentsStates: {} } } });
      send({ method: "item/started", params: { threadId: "t-main", turnId, item: { type: "subAgentActivity", id: "sa-par-b", kind: "started", agentPath: "/root/role_b", agentThreadId: "t-par-b" } } });
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-par-b", tool: "spawnAgent", status: "completed", prompt: "Audit B", receiverThreadIds: ["t-par-b"], agentsStates: { "t-par-b": { status: "running" } } } } });
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-par-a", tool: "spawnAgent", status: "completed", prompt: "Audit A", receiverThreadIds: ["t-par-a"], agentsStates: { "t-par-a": { status: "running" } } } } });
      // Closing a still-running subagent must record interrupted/failed, never fabricated completed!
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-close-running", tool: "closeAgent", status: "completed", receiverThreadIds: ["t-par-b"], agentsStates: { "t-par-b": { status: "running" } } } } });
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "subAgentActivity", id: "sa-par-a-done", kind: "completed", agentPath: "/root/role_a", agentThreadId: "t-par-a" } } });
      // wait completes with errored status for t-sub-fail; a trailing subAgentActivity(completed) must NOT overwrite failed or clear detail!
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-wait-1", tool: "wait", status: "completed", receiverThreadIds: ["t-sub-fail"], agentsStates: { "t-sub-fail": { status: "errored", message: "shader crash" } } } } });
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "subAgentActivity", id: "sa-stale-ok", kind: "completed", agentPath: "/root/shader_auditor", agentThreadId: "t-sub-fail" } } });
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "subAgentActivity", id: "sa-2", kind: "completed", agentPath: "/root/explorer", agentThreadId: "t-sub-ok" } } });
      // Same-turn follow-up on settled t-sub-ok starts a fresh helper assignment instead of being silently dropped.
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-send-same", tool: "sendInput", status: "completed", prompt: "Same-turn follow-up", receiverThreadIds: ["t-sub-ok"], agentsStates: {} } } });
      send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "subAgentActivity", id: "sa-same-done", kind: "completed", agentPath: "/root/explorer", agentThreadId: "t-sub-ok" } } });
      send({ method: "item/agentMessage/delta", params: { threadId: "t-main", itemId: "main-msg-1", delta: "Turn 1 done" } });
      send({ method: "thread/tokenUsage/updated", params: { threadId: "t-main", tokenUsage: { total: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 0 }, last: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 0 }, modelContextWindow: 100000 } } });
      send({ method: "turn/completed", params: { threadId: "t-main", turn: { id: turnId, status: "completed" } } });
      return;
    }
    // Turn 2: unknown late subAgentActivity referencing turn-1 must be ignored rather than creating a phantom step in turn-2,
    // while sendInput reusing t-sub-ok in turn-2 starts a fresh turn-2 helper assignment instead of mutating turn-1.
    send({ method: "item/completed", params: { threadId: "t-main", turnId: "turn-1", item: { type: "subAgentActivity", id: "sa-late", kind: "completed", agentPath: "/root/ghost", agentThreadId: "t-ghost" } } });
    send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-send-2", tool: "sendInput", status: "completed", prompt: "Follow up", receiverThreadIds: ["t-sub-ok"], agentsStates: {} } } });
    send({ method: "item/completed", params: { threadId: "t-main", turnId, item: { type: "collabAgentToolCall", id: "call-close-2", tool: "closeAgent", status: "completed", receiverThreadIds: ["t-sub-ok"], agentsStates: { "t-sub-ok": { status: "completed", message: "Follow up done" } } } } });
    send({ method: "item/agentMessage/delta", params: { threadId: "t-main", itemId: "main-msg-2", delta: "Turn 2 done" } });
    send({ method: "turn/completed", params: { threadId: "t-main", turn: { id: turnId, status: "completed" } } });
  }
});
`,
      );
      const codexText: string[] = [];
      const codexTools: { id: string; status: string; detail?: string; step?: unknown }[] = [];
      const codexProgress: { id: string; progress: unknown }[] = [];
      let finishTurn!: (o: { usage?: { input?: number } }) => void;
      let turnDone = new Promise<{ usage?: { input?: number } }>((r) => (finishTurn = r));
      const codexSession = codexDriver({ command: [process.execPath, codexScript] }).start(
        { cwd: temp, env: { OMG_HOME: path.join(temp, "home") } },
        {
          session() {},
          text: (_id, d) => codexText.push(d),
          tool: (id, _title, status, detail, step) => codexTools.push({ id, status, detail, step }),
          helperProgress: (id, progress) => codexProgress.push({ id, progress }),
          confirm: async () => "no",
          questions: async () => undefined,
          ended: (o) => finishTurn(o),
          exited() {},
        },
      );
      try {
        codexSession.send({ text: "run 1", images: [] });
        const outcome1 = await turnDone;
        expect(codexText.join("")).toBe("Turn 1 done");
        expect(outcome1.usage?.input).toBe(200);
        // Five distinct helper tool IDs: call-spawn-1, explorer, call-par-a, call-par-b, and same-turn follow-up call-send-same.
        const byId = new Map<string, { status: string; detail?: string; step?: unknown }>();
        for (const entry of codexTools) byId.set(entry.id, entry);
        expect(byId.size).toBe(5);
        expect(byId.get("call-spawn-1")).toMatchObject({ status: "failed", detail: "shader crash", step: { action: "helper", target: "Inspect shaders", helper: { mode: "tracked", role: "shader_auditor", outcome: "failed" } } });
        expect(byId.get("call-par-a")).toMatchObject({ status: "done", step: { action: "helper", target: "Audit A", helper: { mode: "tracked", role: "role_a", outcome: "completed" } } });
        expect(byId.get("call-par-b")).toMatchObject({ status: "failed", step: { action: "helper", target: "Audit B", helper: { mode: "tracked", role: "role_b", outcome: "interrupted" } } });
        expect(byId.get("call-send-same")).toMatchObject({ status: "done", step: { action: "helper", target: "Same-turn follow-up", helper: { mode: "tracked", role: "explorer", outcome: "completed" } } });
        const okEntry = [...byId.entries()].find(([, entry]) => (entry.step as { target?: string })?.target === "explorer");
        expect(okEntry?.[1]).toMatchObject({ status: "done", step: { helper: { mode: "tracked", outcome: "completed", steps: 1 } } });
        expect(codexProgress).toContainEqual(
          expect.objectContaining({
            id: okEntry?.[0],
            progress: expect.objectContaining({ state: "running", steps: 1, activity: { action: "command", target: "bun test" } }),
          }),
        );
        // Non-zero exit code on child command records `failed` in `recent` and clears active `activity`.
        const okAfterExit = codexProgress.filter((entry) => entry.id === okEntry?.[0] && entry.progress !== null).at(-1);
        expect(okAfterExit?.progress).toMatchObject({ recent: [{ status: "failed" }] });
        expect((okAfterExit?.progress as { activity?: unknown } | undefined)?.activity).toBeUndefined();

        codexText.length = 0;
        const turn1Ids = new Set(byId.keys());
        turnDone = new Promise((r) => (finishTurn = r));
        codexSession.send({ text: "run 2", images: [] });
        await turnDone;
        expect(codexText.join("")).toBe("Turn 2 done");
        const turn2Only = codexTools.filter((entry) => !turn1Ids.has(entry.id));
        expect(turn2Only.some((entry) => (entry.step as { target?: string })?.target === "ghost")).toBe(false);
        expect(turn2Only.at(-1)).toMatchObject({ status: "done", detail: "Follow up done", step: { action: "helper", target: "Follow up" } });
      } finally {
        await codexSession.close();
      }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("ACP preserves helper roles across empty completion payloads, keeps text segments across known tool completions, and isolates cross-session approvals", async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "omg-subagent-acp-"));
    try {
      const acpScript = path.join(temp, "sub-acp.mjs");
      writeFileSync(
        acpScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId;
let pendingPerms = 2;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-parent" } });
  if (msg.id === 99 || msg.id === 100) {
    pendingPerms--;
    if (pendingPerms === 0) return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call", toolCallId: "shared-1", name: "edit_file", kind: "edit", status: "in_progress", title: "Edit secret.ts", rawInput: { path: "secret.ts" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part A " } } } });
    // Duplicate running update AND completion of already-known shared-1 must NOT split the streaming text segment.
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call_update", toolCallId: "shared-1", name: "edit_file", kind: "edit", status: "in_progress", title: "Edit secret.ts", rawInput: { path: "secret.ts" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call_update", toolCallId: "shared-1", status: "completed", rawInput: {} } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part B" } } } });
    // invoke_subagent carries Role on start and empty rawInput: {} on completion; duplicate sparse completion must still keep Role.
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call", toolCallId: "inv-1", name: "invoke_subagent", kind: "other", status: "in_progress", title: "Run invoke_subagent", rawInput: { Role: "Quick Echo", TypeName: "research" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call_update", toolCallId: "inv-1", status: "completed", rawInput: {} } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call_update", toolCallId: "inv-1", status: "completed", rawInput: {} } } });
    // Cancelled tracked helper settles as failed/interrupted; background task stays launch-only instead of fabricating completed.
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call", toolCallId: "sub-cancel", name: "task", kind: "other", status: "in_progress", rawInput: { description: "Cancel me", role: "reviewer" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call_update", toolCallId: "sub-cancel", status: "cancelled" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call", toolCallId: "sub-async", name: "task", kind: "other", status: "in_progress", rawInput: { description: "Async worker", run_in_background: true } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-parent", update: { sessionUpdate: "tool_call_update", toolCallId: "sub-async", status: "completed" } } });
    // Foreign sessionId (even with path) and missing sessionId permission requests reusing toolCallId "shared-1" must NOT inherit secret.ts or offer always.
    send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { sessionId: "acp-child", toolCall: { toolCallId: "shared-1", title: "Child op", kind: "edit", rawInput: { path: "other.ts" } }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }] } });
    send({ jsonrpc: "2.0", id: 100, method: "session/request_permission", params: { toolCall: { toolCallId: "shared-1", title: "Unscoped op", kind: "other" }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }] } });
  }
});
`,
      );
      const acpTextSegments: { id: string; delta: string }[] = [];
      const acpTools: { title: string; status: string; step?: unknown }[] = [];
      const acpConfirms: { title: string; always: boolean; key?: string }[] = [];
      let acpEnd!: (o: unknown) => void;
      const acpDone = new Promise((r) => (acpEnd = r));
      const acpSession = acpDriver(
        { id: "antigravity", title: "Antigravity CLI", driver: "acp", command: process.execPath, args: [acpScript] },
        { program: process.execPath },
      ).start(
        { cwd: temp, env: { OMG_HOME: path.join(temp, "home") } },
        {
          session() {},
          text: (id, delta) => acpTextSegments.push({ id, delta }),
          tool: (_id, title, status, _detail, step) => acpTools.push({ title, status, step }),
          confirm: async (req) => {
            acpConfirms.push({ title: req.title, always: req.always, key: req.key });
            return "yes";
          },
          questions: async () => undefined,
          ended: (o) => acpEnd(o),
          exited() {},
        },
      );
      try {
        acpSession.send({ text: "check", images: [] });
        await acpDone;
        expect(new Set(acpTextSegments.map((s) => s.id)).size).toBe(1);
        expect(acpTextSegments.map((s) => s.delta).join("")).toBe("Part A Part B");
        expect(acpTools.filter((entry) => entry.status === "done" && entry.title === "Used a tool")).toEqual([]);
        expect(acpTools).toContainEqual({
          title: "Started a helper: Quick Echo",
          status: "done",
          step: { action: "helper", name: "start", target: "Quick Echo", helper: { mode: "launch", role: "Quick Echo" } },
        });
        expect(acpTools).toContainEqual(
          expect.objectContaining({
            title: "Asked a helper: Cancel me",
            status: "failed",
            step: expect.objectContaining({ action: "helper", target: "Cancel me", helper: expect.objectContaining({ mode: "tracked", role: "reviewer", outcome: "interrupted" }) }),
          }),
        );
        expect(acpTools).toContainEqual({
          title: "Started a helper: Async worker",
          status: "done",
          step: { action: "helper", name: "start", target: "Async worker", helper: { mode: "launch" } },
        });
        expect(acpConfirms).toEqual([
          { title: "Child op", always: false, key: undefined },
          { title: "Unscoped op", always: false, key: undefined },
        ]);
      } finally {
        await acpSession.close();
      }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("AgentProcess reports redacted stderr/non-JSON stdout on timeout, survives null/BOM JSON, and rejects after exit or EOF", async () => {
    // 1. Timeout includes ANSI-stripped, secret-redacted stderr (and falls back to unterminated non-JSON stdout).
    const stderrChild = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const stderrAgent = new AgentProcess(stderrChild, { title: "Demo", notRun: (e) => e.message, record: () => {}, exited: () => {} });
    stderrChild.stderr.write("\x1b[31mLogin failed with Bearer sk-ant-secret12345678\x1b[0m\n");
    await expect(stderrAgent.request(1, { jsonrpc: "2.0", id: 1, method: "initialize" }, "initialize", 30)).rejects.toThrow(/Demo didn't answer initialize: Login failed with Bearer \[redacted\]/);

    const promptChild = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const promptAgent = new AgentProcess(promptChild, { title: "Demo", notRun: (e) => e.message, record: () => {}, exited: () => {} });
    promptChild.stdout.write("Select login method > "); // unterminated interactive prompt without trailing newline
    await expect(promptAgent.request(1, { jsonrpc: "2.0", id: 1, method: "initialize" }, "initialize", 30)).rejects.toThrow(/Demo didn't answer initialize: Select login method >/);

    // 2. readRecords skips `null` without crashing, strips leading UTF-8 BOM, and fails pending requests on early stdout EOF.
    const seen: Record<string, unknown>[] = [];
    const eofChild = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const eofAgent = new AgentProcess(eofChild, { title: "Demo", notRun: (e) => e.message, record: (rec) => seen.push(rec), exited: () => {} });
    eofChild.stdout.write("null\n\uFEFF{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);
    const pending = eofAgent.request(2, { jsonrpc: "2.0", id: 2, method: "ping" }, "ping", 5_000);
    eofChild.stdout.end();
    await expect(pending).rejects.toThrow(/Demo closed output without answering/);
    // Subsequent requests after exit reject immediately rather than waiting for timeout.
    eofChild.emit("close", 1, null);
    await expect(eofAgent.request(3, { jsonrpc: "2.0", id: 3, method: "ping" }, "ping", 5_000)).rejects.toThrow(/Demo quit \(1\)/);

    // 3. Throwing inside the record handler is isolated instead of crashing the engine, and subsequent records still deliver.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const recovered: Record<string, unknown>[] = [];
      const throwChild = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      new AgentProcess(throwChild, {
        title: "Demo",
        notRun: (e) => e.message,
        record: (rec) => {
          if (rec.boom) throw new Error("unexpected payload shape");
          recovered.push(rec);
        },
        exited: () => {},
      });
      expect(() => throwChild.stdout.write('{"boom":true}\n{"ok":true}\n')).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(recovered).toEqual([{ ok: true }]);
    } finally {
      errSpy.mockRestore();
    }
  });

  test("ACP stages additionalDirectories before session/new, supports id-only model config, clears model cache on plugin.changed, and ai_answer falls back from ACP default", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-acp-harden-")));
    const game = path.join(temp, "game");
    const home = path.join(temp, "home");
    mkdirSync(path.join(game, ".agents/skills/hero-kit"), { recursive: true });
    writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
    writeFileSync(path.join(game, ".agents/skills/hero-kit/SKILL.md"), "---\nname: hero-kit\ndescription: Hero.\n---\n");
    const acpScript = path.join(temp, "harden-acp.mjs");
    writeFileSync(
      acpScript,
      `import { existsSync } from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let modelId = "m1";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { additionalDirectories: true } } } });
  }
  if (msg.method === "session/new") {
    const dirs = msg.params?.additionalDirectories ?? [];
    if (dirs.length && !dirs.every((d) => existsSync(d))) {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "missing additionalDirectory" } });
    }
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-1",
        // No category field, only id: "model" with empty options; legacy models should work for both listing and switching.
        configOptions: [{ id: "model", type: "select", currentValue: "", options: [] }],
        models: { currentModelId: modelId, availableModels: [{ id: "m1", name: "M1" }, { id: "m2", name: "M2" }] },
      },
    });
  }
  if (msg.method === "session/set_model") {
    modelId = msg.params.modelId;
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "used:" + modelId } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    let modelVer = 1;
    const dynamicDriver = (): AgentDriver => ({
      title: "Dynamic ACP",
      installed: () => true,
      models: async () => [{ id: `dyn-v${modelVer}`, title: `Dyn v${modelVer}` }],
      start: () => {
        throw new Error("unused");
      },
    });
    const fallbackDriver: AgentDriver = {
      title: "Fallback",
      installed: () => true,
      models: async () => [{ id: "fb-1", title: "FB 1" }],
      answer: async ({ prompt }) => `answered:${prompt}`,
      start: () => {
        throw new Error("unused");
      },
    };
    const acpSpec = { id: "harden", title: "Harden ACP", driver: "acp" as const, command: process.execPath, args: [acpScript] };
    let emitPluginChanged!: (name: string) => void;
    let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
    try {
      engine = await startEngine({
        home,
        modules: [
          projectModule(),
          providersModule(),
          ({ publish }) => {
            emitPluginChanged = (name) => publish("plugin.changed", { name });
            return { stop: async () => {} };
          },
          chatModule({
            drivers: { fallback: fallbackDriver },
            more: () => ({ harden: acpDriver(acpSpec, { program: process.execPath }), dyn: dynamicDriver() }),
          }),
        ],
      });
      const c = new EngineClient({ url: engine.url, token: engine.token, cwd: game });
      // ACP stages skills before session/new (additionalDirectories exists) and switches legacy model even with empty configOptions[model].
      expect(((await c.run("chat_models", { agent: "harden" })).data as { models: ChatModel[] }).models.map((m) => m.id)).toEqual(["m1", "m2"]);
      await c.run("chat_start", { agent: "harden", model: "m2" });
      const turn = (await c.run("chat_send", { text: "go" })).data as Turn;
      expect(turn.items.some((item) => item.kind === "agent" && item.text.includes("used:m2"))).toBe(true);

      // ai_answer without explicit agent falls back to an installed driver that implements `answer`.
      const answered = (await c.run("ai_answer", { prompt: "hi" })).data as { agent: string; answer: string };
      expect(answered).toEqual({ agent: "fallback", answer: "answered:hi" });

      // plugin.changed evicts cached models for plugin agents.
      expect(((await c.run("chat_models", { agent: "dyn" })).data as { models: ChatModel[] }).models.map((m) => m.id)).toEqual(["dyn-v1"]);
      modelVer = 2;
      expect(((await c.run("chat_models", { agent: "dyn" })).data as { models: ChatModel[] }).models.map((m) => m.id)).toEqual(["dyn-v1"]);
      emitPluginChanged("dyn");
      expect(((await c.run("chat_models", { agent: "dyn" })).data as { models: ChatModel[] }).models.map((m) => m.id)).toEqual(["dyn-v2"]);
    } finally {
      await engine?.close();
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Studio-scoped and page-only plugin.changed reloads do not restart live chat agents", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-hotreload-chat-")));
    const home = path.join(temp, "home");
    const studio = path.join(temp, "studio");
    const game = path.join(temp, "game");
    mkdirSync(home, { recursive: true });
    mkdirSync(studio, { recursive: true });
    mkdirSync(game, { recursive: true });
    writeFileSync(path.join(studio, "ohmygame.json"), JSON.stringify({ plugin: "plugin" }));
    writeFileSync(path.join(game, "ohmygame.json"), "{}");

    let starts = 0;
    let closes = 0;
    let seq = 0;
    const countingDriver: AgentDriver = {
      title: "Counter",
      installed: () => true,
      models: async () => [{ id: "m1", title: "M1" }],
      start: (_opts, sink) => {
        starts++;
        return {
          send: () => {
            const id = `reply-${++seq}`;
            queueMicrotask(() => {
              sink.text(id, "ok");
              sink.ended({});
            });
          },
          stop: () => {},
          close: async () => {
            closes++;
            sink.exited();
          },
        };
      },
    };
    let emit!: (type: "plugin.changed" | "project.plugins", data: unknown) => void;
    let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
    try {
      engine = await startEngine({
        home,
        modules: [
          projectModule(),
          ({ publish }) => {
            emit = (type, data) => publish(type, data);
            return { stop: async () => {} };
          },
          chatModule({ drivers: { counter: countingDriver } }),
        ],
      });
      const studioClient = new EngineClient({ url: engine.url, token: engine.token, cwd: studio });
      const gameClient = new EngineClient({ url: engine.url, token: engine.token, cwd: game });
      await studioClient.run("chat_start", { agent: "counter" });
      await studioClient.run("chat_send", { text: "hello studio" });
      await gameClient.run("chat_start", { agent: "counter" });
      await gameClient.run("chat_send", { text: "hello game" });
      expect(starts).toBe(2);
      expect(closes).toBe(0);

      // Studio-scoped page and entry reloads must NOT close or restart either Studio or external game chats.
      emit("plugin.changed", {
        name: "my-studio-plugin",
        scope: "studio",
        studio,
        revision: 2,
        changed: { pages: true, entries: true, skills: false, agents: false, metadata: false },
      });
      // Global page-only reload must NOT restart any chat either.
      emit("plugin.changed", {
        name: "some-global-plugin",
        scope: "global",
        revision: 3,
        changed: { pages: true, entries: false, skills: false, agents: false, metadata: true },
      });
      // Unchanged project.plugins re-emission must NOT restart chats.
      emit("project.plugins", { project: game, plugins: [] });
      emit("project.plugins", { project: game, plugins: [] });
      await new Promise((r) => setTimeout(r, 80));
      expect(closes).toBe(0);

      // Both chats continue reusing the same live agent session without respawn.
      await studioClient.run("chat_send", { text: "second studio" });
      await gameClient.run("chat_send", { text: "second game" });
      expect(starts).toBe(2);
    } finally {
      await engine?.close();
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Plugin Studio chats deliver unified authoring instructions per driver (CLI vs MCP), and ACP without additionalDirectories uses project-relative Skill paths and refreshes on resume", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-studio-instr-")));
    const home = path.join(temp, "home");
    const studio = path.join(temp, "studio");
    const game = path.join(temp, "game");
    mkdirSync(home, { recursive: true });
    mkdirSync(path.join(studio, "plugin"), { recursive: true });
    mkdirSync(path.join(studio, ".agents", "skills", "ohmygame-plugin"), { recursive: true });
    mkdirSync(game, { recursive: true });
    writeFileSync(path.join(studio, "ohmygame.json"), JSON.stringify({ plugin: "plugin" }));
    writeFileSync(path.join(studio, ".agents", "skills", "ohmygame-plugin", "SKILL.md"), "---\nname: ohmygame-plugin\ndescription: Old\n---\nold\n");
    writeFileSync(path.join(game, "ohmygame.json"), "{}");

    let seenCliStudio: string | undefined;
    let seenMcpStudio: string | undefined;
    const seenMcpRefreshes: (boolean | undefined)[] = [];
    const captureDriver = (usesMcp: boolean): AgentDriver => ({
      title: usesMcp ? "MCP Agent" : "CLI Agent",
      instructions: "Base instructions.",
      usesMcp,
      models: async () => [],
      start(opts, sink) {
        if (usesMcp) {
          seenMcpStudio = opts.studio;
          seenMcpRefreshes.push(opts.refreshInstructions);
        } else {
          seenCliStudio = opts.studio;
        }
        return {
          send: () => {
            if (!opts.resume) sink.session(`sess-${usesMcp ? "mcp" : "cli"}-${seenMcpRefreshes.length}`);
            sink.text("t1", "ok");
            sink.ended({});
          },
          stop() {},
          close: async () => {},
        };
      },
    });

    let engine: RunningEngine | undefined;
    try {
      engine = await startEngine({
        home,
        modules: [projectModule(), chatModule({ drivers: { cli: captureDriver(false), mcp: captureDriver(true) } })],
      });
      const studioClient = new EngineClient({ url: engine.url, token: engine.token, cwd: studio });
      const gameClient = new EngineClient({ url: engine.url, token: engine.token, cwd: game });

      // CLI driver in Studio receives CLI `--studio` commands and syncs the authoring Skill before staging.
      const cliChat = ((await studioClient.run("chat_start", { agent: "cli" })).data as { id: string }).id;
      const cliInstr = (await studioClient.run("chat_instructions", { chat: cliChat })).data as { instructions?: string };
      expect(cliInstr.instructions).toContain("omg plugin dev plugin --studio --yes");
      expect(cliInstr.instructions).toContain("omg plugin shot <name> --strict");
      await studioClient.run("chat_send", { chat: cliChat, text: "hi" });
      expect(seenCliStudio).toContain("omg plugin check plugin");
      expect(readFileSync(path.join(studio, ".agents", "skills", "ohmygame-plugin", "SKILL.md"), "utf8")).toContain("10-Step Authoring");

      // MCP driver in Studio receives MCP tool names (`studio: true`).
      const mcpChat = ((await studioClient.run("chat_start", { agent: "mcp" })).data as { id: string }).id;
      const mcpInstr = (await studioClient.run("chat_instructions", { chat: mcpChat })).data as { instructions?: string };
      expect(mcpInstr.instructions).toContain("`plugin_dev` with `studio: true`");
      expect(mcpInstr.instructions).toContain("`plugin_shot`");
      await studioClient.run("chat_send", { chat: mcpChat, text: "hi" });
      expect(seenMcpStudio).toContain("`plugin_check`");
      expect(seenMcpRefreshes).toEqual([undefined]); // Fresh session already sends full instructions

      // Pre-upgrade resumed chat (has session, no `studioDigest`) STILL sets `refreshInstructions: true` even though
      // workspace Skill files were already synced earlier — and a second chat does the same without starvation.
      const legacy1 = path.join(studio, ".ohmygame", "chats", "legacy1.jsonl");
      const legacy2 = path.join(studio, ".ohmygame", "chats", "legacy2.jsonl");
      writeFileSync(legacy1, `${JSON.stringify({ meta: { version: 1, id: "legacy1", agent: "mcp", title: "Legacy 1", createdAt: "2026-01-01T00:00:00.000Z", session: "old-s1" } })}\n`);
      writeFileSync(legacy2, `${JSON.stringify({ meta: { version: 1, id: "legacy2", agent: "mcp", title: "Legacy 2", createdAt: "2026-01-01T00:00:00.000Z", session: "old-s2" } })}\n`);
      await studioClient.run("chat_send", { chat: "legacy1", text: "resume 1" });
      await studioClient.run("chat_send", { chat: "legacy2", text: "resume 2" });
      expect(seenMcpRefreshes).toEqual([undefined, true, true]);
      // Ordinary game project does NOT receive Plugin Studio authoring instructions.
      const gameChat = ((await gameClient.run("chat_start", { agent: "cli" })).data as { id: string }).id;
      const gameInstr = (await gameClient.run("chat_instructions", { chat: gameChat })).data as { instructions?: string };
      expect(gameInstr.instructions ?? "").not.toContain("Plugin Studio workspace");

      // After engine restart with unchanged Skill/instructions, `legacy1` already recorded `studioDigest` and does NOT re-refresh.
      await engine.close();
      engine = await startEngine({
        home,
        modules: [projectModule(), chatModule({ drivers: { cli: captureDriver(false), mcp: captureDriver(true) } })],
      });
      const restartedStudioClient = new EngineClient({ url: engine.url, token: engine.token, cwd: studio });
      await restartedStudioClient.run("chat_send", { chat: "legacy1", text: "resume again" });
      expect(seenMcpRefreshes).toEqual([undefined, true, true, undefined]);

      // ACP without `additionalDirectories` lists workspace-local Skill by project-relative path and re-injects once on resume when `refreshInstructions: true`.
      const acpScript = path.join(temp, "fake-acp-skills.mjs");
      writeFileSync(
        acpScript,
        `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/resume") return out({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/prompt") {
    const joined = (msg.params.prompt || []).map((b) => b.text || "").join("\\n---\\n");
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: joined } } } });
    return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      );
      const seenAcp: string[] = [];
      let endResolve!: () => void;
      const session = acpDriver({ id: "acp-studio", title: "ACP Studio", driver: "acp", command: process.execPath, args: [acpScript] }, { program: process.execPath }).start(
        {
          cwd: studio,
          resume: "old-session",
          env: {},
          studio: "STUDIO_CTX",
          refreshInstructions: true,
          skills: { folders: [path.join(studio, ".agents", "skills", "ohmygame-plugin")], staging: path.join(temp, "staging") },
        },
        {
          session() {},
          text(_id, delta) {
            seenAcp.push(delta);
          },
          tool() {},
          confirm: async () => "no",
          questions: async () => undefined,
          ended() {
            endResolve();
          },
          exited() {},
        },
      );
      const turn1 = new Promise<void>((r) => (endResolve = r));
      session.send({ text: "first", rawText: "first", images: [] });
      await turn1;
      const firstReply = seenAcp.join("");
      expect(firstReply).toContain("STUDIO_CTX");
      expect(firstReply).toContain(".agents/skills/ohmygame-plugin/SKILL.md");
      seenAcp.length = 0;
      const turn2 = new Promise<void>((r) => (endResolve = r));
      session.send({ text: "second", rawText: "second", images: [] });
      await turn2;
      expect(seenAcp.join("")).not.toContain("STUDIO_CTX");
      await session.close();
    } finally {
      await engine?.close();
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Antigravity ACP driver probes sign-in status via `agy login --status`", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-agy-auth-")));
    const fakeAgy = path.join(temp, process.platform === "win32" ? "agy.cmd" : "agy");
    const fixture = path.resolve(import.meta.dirname, "fixtures/fake-agy.ts");
    writeFileSync(
      fakeAgy,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
      { mode: 0o755 },
    );
    const prevAuth = process.env.FAKE_AGY_AUTH;
    try {
      const driver = acpDriver(
        { id: "antigravity", title: "Antigravity CLI", driver: "acp", command: "agy", args: ["acp"] },
        { program: fakeAgy },
      );
      process.env.FAKE_AGY_AUTH = "signed-in";
      expect(await driver.auth?.()).toEqual({ signedIn: true, account: "tester@example.com", detail: "Google OAuth" });
      process.env.FAKE_AGY_AUTH = "signed-out";
      expect(await driver.auth?.()).toEqual({ signedIn: false });
      process.env.FAKE_AGY_AUTH = "signed-out-zero";
      expect(await driver.auth?.()).toEqual({ signedIn: false });
      process.env.FAKE_AGY_AUTH = "old";
      expect(await driver.auth?.()).toBeUndefined();
    } finally {
      if (prevAuth === undefined) delete process.env.FAKE_AGY_AUTH;
      else process.env.FAKE_AGY_AUTH = prevAuth;
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("driver usage accounting: ACP load/resume cost & token normalization, Codex idle baseline/stale turnId/exit recovery, Claude fork baseline, and Pi exit-during-stats recovery", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-usage-drivers-")));
    try {
    const game = path.join(temp, "game");
    mkdirSync(game);
    writeFileSync(path.join(game, "ohmygame.json"), "{}\n");

    // 1. ACP driver: session/load keeps replayed cost baseline while dropping replayed context; session/resume starts
    // with unknown cost baseline; output-only and fresh-only totalTokens usage are preserved; pure /usage emits nothing.
    const acpScript = path.join(temp, "fake-acp-usage.mjs");
    writeFileSync(
      acpScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const mode = process.env.ACP_MODE || "load";
let prompts = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return out({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: mode === "load" || mode === "load-eur",
          sessionCapabilities: mode === "resume" ? { resume: {} } : {},
        },
      },
    });
  }
  if (msg.method === "session/load") {
    const cost = mode === "load-eur" ? { amount: 10, currency: "EUR" } : { amount: 1.0, currency: "USD" };
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "usage_update", cost, used: 2222, size: 10000 } } });
    return out({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/resume") {
    return out({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/new") {
    return out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-new" } });
  }
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt?.[0]?.text || "";
    if (text.trim() === "/usage") {
      return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("output-only")) {
      return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { outputTokens: 42 } } });
    }
    if (text.includes("fresh-total")) {
      return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, cachedReadTokens: 30, outputTokens: 10, totalTokens: 50 } } });
    }
    if (text.includes("inclusive-write")) {
      return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 10, cachedWriteTokens: 20, outputTokens: 10, totalTokens: 110 } } });
    }
    prompts++;
    const cost = prompts === 1 ? 1.05 : 1.12;
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "usage_update", cost: { amount: cost, currency: "USD" }, used: 3000, size: 10000 } } });
    return out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 40, outputTokens: 20 } } });
  }
});
`,
    );

    const runAcpTurn = async (session: ReturnType<AgentDriver["start"]>, text: string) => {
      const done = new Promise<{ usage?: ChatUsage }>((resolve) => {
        onEnd = resolve;
      });
      session.send({ text, rawText: text, images: [] });
      return done;
    };
    let onEnd!: (outcome: { usage?: ChatUsage }) => void;

    // 1a. session/load replay keeps $1.00 baseline -> next turn delta $0.05; /usage omits usage; output-only & fresh-total preserved.
    const acpSpec = { id: "acp-usage", title: "ACP Usage", driver: "acp" as const, command: process.execPath, args: [acpScript] };
    const loadSession = acpDriver(acpSpec, { program: process.execPath }).start(
      { cwd: game, resume: "s-load", env: { ACP_MODE: "load" } },
      { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended: (o) => onEnd(o), exited() {} },
    );
    try {
      expect((await runAcpTurn(loadSession, "/usage")).usage).toBeUndefined();
      expect((await runAcpTurn(loadSession, "work")).usage).toEqual({ input: 60, cacheRead: 40, cacheWrite: 0, output: 20, costUsd: 0.05, context: { used: 3000, window: 10000 } });
      expect((await runAcpTurn(loadSession, "/usage")).usage).toBeUndefined();
      expect((await runAcpTurn(loadSession, "output-only")).usage).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, output: 42 });
      expect((await runAcpTurn(loadSession, "fresh-total")).usage).toEqual({ input: 10, cacheRead: 30, cacheWrite: 0, output: 10 });
      expect((await runAcpTurn(loadSession, "inclusive-write")).usage).toEqual({ input: 70, cacheRead: 10, cacheWrite: 20, output: 10 });
    } finally {
      await loadSession.close();
    }

    // 1c. Non-USD replayed baseline followed by USD update must not treat cumulative USD cost as delta from 0.
    const eurLoadSession = acpDriver(acpSpec, { program: process.execPath }).start(
      { cwd: game, resume: "s-eur", env: { ACP_MODE: "load-eur" } },
      { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended: (o) => onEnd(o), exited() {} },
    );
    try {
      expect((await runAcpTurn(eurLoadSession, "first")).usage?.costUsd).toBeUndefined();
      expect((await runAcpTurn(eurLoadSession, "second")).usage?.costUsd).toBe(0.07);
    } finally {
      await eurLoadSession.close();
    }

    // 1b. session/resume without replayed baseline treats turn 1 cost as unknown, then turn 2 reports accurate delta $0.07.
    const resumeSession = acpDriver(acpSpec, { program: process.execPath }).start(
      { cwd: game, resume: "s-resume", env: { ACP_MODE: "resume" } },
      { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended: (o) => onEnd(o), exited() {} },
    );
    try {
      const turn1 = await runAcpTurn(resumeSession, "first");
      expect(turn1.usage?.costUsd).toBeUndefined();
      const turn2 = await runAcpTurn(resumeSession, "second");
      expect(turn2.usage?.costUsd).toBe(0.07);
    } finally {
      await resumeSession.close();
    }

    // 2. Codex driver: idle historical total on resume sets baseline (50, not 1050), stale turnId ignored, stale context cleared, pendingUsage recovered on exit.
    const codexScript = path.join(temp, "fake-codex-usage.mjs");
    writeFileSync(
      codexScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let turns = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return out({ id: msg.id, result: {} });
  if (msg.method === "config/read") return out({ id: msg.id, result: { config: {} } });
  if (msg.method === "thread/goal/get") return out({ id: msg.id, result: { goal: null } });
  if (msg.method === "thread/resume") {
    out({ id: msg.id, result: { thread: { id: msg.params.threadId }, model: "gpt-6.3-astra" } });
    // Historical baseline emitted immediately after resume, before turn/start.
    out({ method: "thread/tokenUsage/updated", params: { threadId: msg.params.threadId, tokenUsage: { total: { inputTokens: 9000, outputTokens: 0, cachedInputTokens: 0 }, last: { inputTokens: 1000, outputTokens: 0, cachedInputTokens: 0 }, modelContextWindow: 100000 } } });
    return;
  }
  if (msg.method === "turn/start") {
    turns++;
    const turnId = "turn-" + turns;
    if (turns === 1) {
      // Delayed historical resume snapshot arriving after turn/start was sent but before turn/start binds turnId.
      out({ method: "thread/tokenUsage/updated", params: { threadId: msg.params.threadId, tokenUsage: { total: { inputTokens: 9000, outputTokens: 0, cachedInputTokens: 0 }, last: { inputTokens: 1000, outputTokens: 0, cachedInputTokens: 0 }, modelContextWindow: 100000 } } });
    }
    out({ id: msg.id, result: { turn: { id: turnId } } });
    out({ method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: turnId } } });
    if (turns === 1) {
      out({ method: "thread/tokenUsage/updated", params: { threadId: msg.params.threadId, turnId, tokenUsage: { total: { inputTokens: 9050, outputTokens: 10, cachedInputTokens: 0 }, last: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 0 }, modelContextWindow: 100000 } } });
      out({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed" } } });
    } else if (turns === 2) {
      // Stale notification from turn-1 must be ignored; turn-2 omits modelContextWindow so stale context must not leak.
      out({ method: "thread/tokenUsage/updated", params: { threadId: msg.params.threadId, turnId: "turn-1", tokenUsage: { total: { inputTokens: 9999, outputTokens: 99, cachedInputTokens: 0 }, last: { inputTokens: 999, outputTokens: 99, cachedInputTokens: 0 }, modelContextWindow: 100000 } } });
      out({ method: "thread/tokenUsage/updated", params: { threadId: msg.params.threadId, turnId, tokenUsage: { total: { inputTokens: 9080, outputTokens: 15, cachedInputTokens: 0 }, last: { inputTokens: 30, outputTokens: 5, cachedInputTokens: 0 } } } });
      out({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed" } } });
    } else {
      // Turn 3 reports partial usage then crashes without turn/completed.
      out({ method: "thread/tokenUsage/updated", params: { threadId: msg.params.threadId, turnId, tokenUsage: { total: { inputTokens: 9200, outputTokens: 45, cachedInputTokens: 0 }, last: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 0 }, modelContextWindow: 100000 } } });
      setTimeout(() => process.exit(2), 30);
    }
  }
});
`,
    );
    let codexExited!: () => void;
    const codexExitPromise = new Promise<void>((resolve) => (codexExited = resolve));
    let codexPendingOnExit: ChatUsage | undefined;
    const codexSession = codexDriver({ command: [process.execPath, codexScript] }).start(
      { cwd: game, resume: "t-resumed", env: {} },
      {
        session() {},
        text() {},
        tool() {},
        confirm: async () => "no",
        questions: async () => undefined,
        ended: (o) => onEnd(o),
        exited: () => {
          codexPendingOnExit = codexSession.pendingUsage?.();
          codexExited();
        },
      },
    );
    try {
      const c1 = await new Promise<{ usage?: ChatUsage }>((resolve) => {
        onEnd = resolve;
        codexSession.send({ text: "one", images: [] });
      });
      expect(c1.usage).toEqual({ input: 50, output: 10, cacheRead: 0, cacheWrite: 0, context: { used: 60, window: 100000 } });
      const c2 = await new Promise<{ usage?: ChatUsage }>((resolve) => {
        onEnd = resolve;
        codexSession.send({ text: "two", images: [] });
      });
      expect(c2.usage).toEqual({ input: 30, output: 5, cacheRead: 0, cacheWrite: 0 });
      codexSession.send({ text: "three", images: [] });
      await codexExitPromise;
      expect(codexPendingOnExit).toEqual({ input: 120, output: 30, cacheRead: 0, cacheWrite: 0, context: { used: 150, window: 100000 } });
    } finally {
      await codexSession.close();
    }

    // 3. Claude driver: checkpoint-keyed cost baseline keeps exact delta on known earlier/latest fork marks and treats unknown marks as unknown.
    const claudeScript = path.resolve(import.meta.dirname, "fixtures/fake-claude.ts");
    const claudeEnv = { FAKE_CLAUDE_ARGS: path.join(temp, "claude.args") };
    let claudeSid = "";
    const claudeMarks: string[] = [];
    const claudeSession1Tracked = claudeDriver({ command: [process.execPath, claudeScript] }).start(
      { cwd: game, env: claudeEnv },
      { session(id) { claudeSid = id; }, mark(id) { claudeMarks.push(id); }, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended: (o) => onEnd(o), exited() {} },
    );
    try {
      for (const prompt of ["m1", "m2", "m3"]) {
        await new Promise<{ usage?: ChatUsage }>((resolve) => {
          onEnd = resolve;
          claudeSession1Tracked.send({ text: prompt, images: [] });
        });
      }
    } finally {
      await claudeSession1Tracked.close();
    }
    const claudeForkedKnown = claudeDriver({ command: [process.execPath, claudeScript] }).start(
      { cwd: game, fork: { session: claudeSid, through: claudeMarks[0]! }, env: claudeEnv },
      { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended: (o) => onEnd(o), exited() {} },
    );
    try {
      const forkedTurn1 = await new Promise<{ usage?: ChatUsage }>((resolve) => {
        onEnd = resolve;
        claudeForkedKnown.send({ text: "branch work", images: [] });
      });
      expect(forkedTurn1.usage?.costUsd).toBe(0.0123);
    } finally {
      await claudeForkedKnown.close();
    }
    const claudeForkedUnknown = claudeDriver({ command: [process.execPath, claudeScript] }).start(
      { cwd: game, fork: { session: claudeSid, through: "u-unknown" }, env: claudeEnv },
      { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended: (o) => onEnd(o), exited() {} },
    );
    try {
      const forkedTurnUnknown = await new Promise<{ usage?: ChatUsage }>((resolve) => {
        onEnd = resolve;
        claudeForkedUnknown.send({ text: "branch unknown", images: [] });
      });
      expect(forkedTurnUnknown.usage?.costUsd).toBeUndefined();
    } finally {
      await claudeForkedUnknown.close();
    }

    // 4. Pi driver: exiting while awaiting post-agent_settled `get_session_stats` preserves accumulated usage via pendingUsage().
    const piScript = path.join(temp, "fake-pi-exit.mjs");
    writeFileSync(
      piScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") return out({ type: "response", id: msg.id, success: true, data: { sessionId: "pi-1" } });
  if (msg.type === "get_fork_messages") return out({ type: "response", id: msg.id, success: true, data: { messages: [] } });
  if (msg.type === "prompt") {
    out({ type: "response", id: msg.id, success: true, data: {} });
    out({ type: "message_end", message: { role: "assistant", usage: { input: 500, output: 80, cacheRead: 200, cacheWrite: 0, cost: { total: 0.04 } } } });
    out({ type: "agent_settled", aborted: false });
    return;
  }
  if (msg.type === "get_session_stats") {
    setTimeout(() => process.exit(2), 20);
  }
});
`,
    );
    let piExited!: () => void;
    const piExitPromise = new Promise<void>((resolve) => (piExited = resolve));
    let piPendingOnExit: ChatUsage | undefined;
    const piSession = piDriver({ command: [process.execPath, piScript] }).start(
      { cwd: game, env: { OMG_HOME: path.join(temp, "home") } },
      {
        session() {},
        text() {},
        tool() {},
        confirm: async () => "no",
        questions: async () => undefined,
        ended() {},
        exited: () => {
          piPendingOnExit = piSession.pendingUsage?.();
          piExited();
        },
      },
    );
    try {
      piSession.send({ text: "hi", images: [] });
      await piExitPromise;
      expect(piPendingOnExit).toEqual({ input: 500, output: 80, cacheRead: 200, cacheWrite: 0, costUsd: 0.04 });
    } finally {
      await piSession.close();
    }
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
    }
  });
});
