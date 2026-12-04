import { defineTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import readline from "node:readline";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestDetails } from "../src/shared/agent-runtimes.js";
import { ClaudeCodeDriver } from "../src/daemon/agent-runtimes/claude-code.js";
import { CodexDriver } from "../src/daemon/agent-runtimes/codex.js";
import * as discovery from "../src/daemon/agent-runtimes/discovery.js";
import { AgentRuntimeService } from "../src/daemon/agent-runtimes/service.js";
import { OpenCodeDriver } from "../src/daemon/agent-runtimes/opencode.js";
import { createServer, type ServerResponse } from "node:http";
import type { DriverContext, HttpBridgeHandlers } from "../src/daemon/agent-runtimes/driver-context.js";
import { AcpDriver, CodexAcpDriver } from "../src/daemon/agent-runtimes/acp.js";
import { AcpActivity } from "../src/daemon/agent-runtimes/acp-activity.js";
import { setPluginAgentDefinitions } from "../src/daemon/agent-runtimes/definitions.js";
import type {
  NativeToolResult,
  NativeTurnSink,
} from "../src/daemon/agent-runtimes/native-session.js";
import { setAgentProcessSpawner } from "../src/daemon/agent-runtimes/process.js";
import { stagedSkillsRoot } from "../src/daemon/agent-runtimes/skills.js";
import { ToolBridge } from "../src/daemon/agent-runtimes/tool-bridge.js";
import { conversationItems } from "../src/daemon/agent.js";
import { usesCodexAcp } from "../src/daemon/conversations.js";
import {
  NativeCodingSession,
  NativeSessionExpiredError, latestNativeSession } from "../src/daemon/agent-runtimes/native-session.js";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  setAgentProcessSpawner(undefined);
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

interface FakeCli {
  exited?: boolean;
  args: string[];
  env: Record<string, string>;
  send(message: unknown): void;
  line(text: string): void;
  exit(code: number): void;
}

/** Replaces the spawner with an in-process CLI that sees what the adapter writes and answers it. */
function fakeCli(
  handle: (
    message: Record<string, unknown>,
    cli: FakeCli,
  ) => void | Promise<void>,
): FakeCli[] {
  const started: FakeCli[] = [];
  setAgentProcessSpawner(((
    _binary: string,
    args: string[],
    options: { env: Record<string, string> },
  ) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      pid: undefined,
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: () => true,
    });
    const cli: FakeCli = {
      args,
      env: options.env,
      send: (message) => stdout.write(`${JSON.stringify(message)}\n`),
      line: (text) => stdout.write(`${text}\n`),
      exit: (code) => {
        cli.exited = true;
        child.exitCode = code;
        stdout.end();
        child.emit("close", code, null);
      },
    };
    stdin.on("finish", () => {
      if (child.exitCode === null) cli.exit(0);
    });
    readline
      .createInterface({ input: stdin })
      .on(
        "line",
        (line) => void handle(JSON.parse(line) as Record<string, unknown>, cli),
      );
    started.push(cli);
    void handle({ type: "spawned" }, cli);
    return child;
  }) as never);
  return started;
}

function recordingSink(
  decide: (
    details: ApprovalRequestDetails,
  ) => "allow" | "allow-always" | "deny" = () => "deny",
) {
  const calls: string[] = [];
  const spent: string[] = [];
  const results = new Map<
    string,
    { result: NativeToolResult; isError: boolean }
  >();
  const asked: ApprovalRequestDetails[] = [];
  let sessionId: string | undefined;
  const sink: NativeTurnSink = {
    text: (key, delta) => calls.push(`text:${key}:${delta}`),
    textDone: (key, text) =>
      calls.push(`textDone:${key}${text !== undefined ? `:${text}` : ""}`),
    thinking: (key, delta) => calls.push(`thinking:${key}:${delta}`),
    thinkingDone: (key) => calls.push(`thinkingDone:${key}`),
    toolCall: (callId, name, args) =>
      calls.push(`toolCall:${callId}:${name}:${JSON.stringify(args)}`),
    toolStarted: (callId) => calls.push(`toolStarted:${callId}`),
    toolUpdate: () => {},
    toolResult: (callId, result, isError) => {
      calls.push(`toolResult:${callId}:${isError}`);
      results.set(callId, { result, isError });
    },
    proposedPlan: (callId, markdown) => calls.push(`proposedPlan:${callId}:${markdown}`),
    limits: (limits) => calls.push(`limits:${JSON.stringify(limits)}`),
    usage: (usage, contextWindow, tokens) =>
      calls.push(
        `usage:${usage.input}:${usage.output}:${contextWindow ?? ""}:${tokens ?? ""}`,
      ),
    spent: (usage, model) =>
      spent.push(
        `${usage.input}:${usage.output}:${usage.cacheRead}:${usage.cacheWrite}${model ? `:${model}` : ""}`,
      ),
    compaction: (phase) => calls.push(`compaction:${phase}`),
    nativeSession: (id) => {
      sessionId = id;
    },
    requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async (details) => {
      asked.push(details);
      return decide(details);
    },
  };
  return { sink, calls, spent, results, asked, sessionId: () => sessionId };
}

async function context(
  overrides: Partial<DriverContext> = {},
  toolName = "echo_tool",
): Promise<DriverContext> {
  const privateDirectory = await mkdtemp(
    path.join(tmpdir(), "ohmygame-agent-"),
  );
  cleanup.push(() => rm(privateDirectory, { recursive: true, force: true }));
  const echo = defineTool({
    name: toolName,
    label: "Echo",
    description: "Echo a value",
    parameters: Type.Object({ value: Type.String() }),
    execute: async (_id, input) => ({
      content: [{ type: "text", text: `echo ${input.value}` }],
      details: {
        artifact: { type: "image", path: "art.png", mediaType: "image/png" },
      },
    }),
  });
  return {
    binaryPath: "/usr/local/bin/fake",
    workspacePath: "/tmp/workspace",
    env: {},
    privateDirectory,
    instructions: "Project instructions",
    bridge: new ToolBridge([echo] as never),
    // Codex's usual mode; Claude Code and OpenCode tests choose theirs where it matters.
    permissionMode: ":workspace",
    skillDirectories: [],
    model: "sonnet",
    reasoningLevel: "high",
    ...overrides,
  };
}

describe("Claude Code adapter", () => {
  it("reports a missing resumed session returned as a terminal CLI error", async () => {
    fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      if (message.type === "user")
        cli.send({
          type: "result",
          subtype: "error_during_execution",
          errors: ["No conversation found with session ID: expired"],
        });
    });
    const driver = new ClaudeCodeDriver(await context({ resume: "expired" }));
    cleanup.push(() => driver.dispose());
    await expect(
      driver.runTurn(
        { text: "continue", images: [], readOnly: false },
        recordingSink().sink,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(NativeSessionExpiredError);
  });

  /** One Claude Code control request of a turn, and what OhMyGame answered it. */
  async function claudeRequest(
    request: Record<string, unknown>,
    readOnly: boolean,
    decide?: Parameters<typeof recordingSink>[0],
    overrides: Partial<DriverContext> = {},
  ) {
    let answer: Record<string, unknown> | undefined;
    fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      if (message.type === "user")
        cli.send({ type: "control_request", request_id: "ask", request });
      if (
        message.type === "control_response" &&
        (message.response as Record<string, unknown>).request_id === "ask"
      ) {
        answer = (message.response as Record<string, unknown>)
          .response as Record<string, unknown>;
        cli.send({ type: "result", subtype: "success" });
      }
    });
    const driver = new ClaudeCodeDriver(await context(overrides));
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink(decide);
    await driver.runTurn(
      { text: "work", images: [], readOnly },
      recorded.sink,
      new AbortController().signal,
    );
    return { answer, asked: recorded.asked, calls: recorded.calls };
  }

  const hook = (tool: string, toolInput: Record<string, unknown> = {}) => ({
    subtype: "hook_callback",
    callback_id: "ohmygame-pre-tool",
    tool_use_id: `${tool}-1`,
    input: {
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input: toolInput,
    },
  });

  it("leaves each tool to Claude Code's own permission rules, showing it as running", async () => {
    for (const [tool, input] of [
      ["Read", { file_path: "/Users/me/.ssh/config" }],
      ["Bash", { command: "npm install" }],
      ["Write", { file_path: "/tmp/workspace/a.txt" }],
      ["TodoWrite", {}],
    ] as const) {
      const turn = await claudeRequest(hook(tool, input), false, () => "allow");
      expect(turn.answer).toEqual({});
      expect(turn.asked).toEqual([]);
      expect(turn.calls).toContain(`toolStarted:${tool}-1`);
    }
  });

  it("keeps planning out of the project and leaves the proposed plan with the person", async () => {
    const refused = (reason: string) => ({
      hookSpecificOutput: expect.objectContaining({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining(reason),
      }),
    });
    for (const readOnly of [false, true])
      expect((await claudeRequest(hook("ExitPlanMode", { plan: "# Plan" }), readOnly)).answer).toEqual(
        refused("proposed plan"),
      );
    for (const [tool, key] of [["Write", "file_path"], ["Edit", "file_path"], ["MultiEdit", "file_path"], ["NotebookEdit", "notebook_path"]] as const) {
      for (const target of ["/tmp/workspace/a.txt", "src/a.txt"])
        expect((await claudeRequest(hook(tool, { [key]: target }), true)).answer).toEqual(
          refused("planning turn"),
        );
      // Claude Code's plan mode writes its own plan file, outside the project.
      expect((await claudeRequest(hook(tool, { [key]: "/home/me/.claude/plans/boss.md" }), true)).answer).toEqual({});
      expect((await claudeRequest(hook(tool, { [key]: "/tmp/workspace/a.txt" }), false)).answer).toEqual({});
    }
    // Claude Code judges commands itself; reads it allows run, and what it would ask about is refused.
    expect(
      (await claudeRequest(hook("Bash", { command: "ls -la" }), true)).answer,
    ).toEqual({});
    const asked = await claudeRequest(
      {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "bash-1",
        input: { command: "npm install" },
      },
      true,
      () => "allow",
    );
    expect(asked.answer).toEqual({
      behavior: "deny",
      message: expect.stringContaining("planning turn"),
    });
    expect(asked.asked).toEqual([]);
  });

  it("asks the person what Claude Code asks and applies its suggestions when always allowed", async () => {
    const suggestions = [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "npm install:*" }],
        behavior: "allow",
        destination: "localSettings",
      },
    ];
    const request = {
      subtype: "can_use_tool",
      tool_name: "Bash",
      tool_use_id: "bash-1",
      input: { command: "npm install three" },
      permission_suggestions: suggestions,
      decision_reason: "\u001b[1mThis command requires approval\u001b[0m",
    };
    const always = await claudeRequest(request, false, () => "allow-always");
    expect(always.asked).toEqual([
      {
        kind: "command",
        tool: "Bash",
        command: "npm install three",
        reason: "This command requires approval",
        always: { scope: "saved", rules: ["Bash(npm install:*)"] },
      },
    ]);
    expect(always.answer).toEqual({
      behavior: "allow",
      updatedInput: { command: "npm install three" },
      updatedPermissions: suggestions,
      decisionClassification: "user_permanent",
    });
    const denied = await claudeRequest(request, false, () => "deny");
    expect(denied.answer).toMatchObject({ behavior: "deny" });
    // When Claude Code withholds always allowing, the person can only allow once.
    const once = await claudeRequest(
      { ...request, suppress_always_allow_rule: true },
      false,
      () => "allow",
    );
    expect(once.asked[0]).not.toHaveProperty("always");
    expect(once.answer).toEqual({
      behavior: "allow",
      updatedInput: { command: "npm install three" },
      decisionClassification: "user_temporary",
    });
  });

  it("reports Claude's subscription windows, keeping each until it is reported again", async () => {
    fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      if (message.type !== "user") return;
      cli.send({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          unifiedWindows: {
            five_hour: { utilization: 0.13, resetsAt: 100 },
            seven_day: { utilization: 0.33, resetsAt: 200 },
          },
        },
      });
      // An older CLI reports only the window that limits it now.
      cli.send({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed_warning",
          rateLimitType: "five_hour",
          utilization: 1.2,
          resetsAt: 100,
        },
      });
      cli.send({ type: "result", subtype: "success" });
    });
    const driver = new ClaudeCodeDriver(await context());
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    await driver.runTurn(
      { text: "work", images: [], readOnly: false },
      recorded.sink,
      new AbortController().signal,
    );
    const reports = recorded.calls
      .filter((call) => call.startsWith("limits:"))
      .map((call) => JSON.parse(call.slice("limits:".length)));
    expect(reports.at(-1)).toEqual([
      {
        id: "claude/five_hour",
        usedPercent: 100,
        windowMinutes: 300,
        resetsAt: 100,
      },
      {
        id: "claude/seven_day",
        usedPercent: 33,
        windowMinutes: 10080,
        resetsAt: 200,
      },
    ]);
  });

  it("asks Claude Code for the named Skills, staged ones by their names in the session's plugin", async () => {
    const skill = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    cleanup.push(() => rm(skill, { recursive: true, force: true }));
    await writeFile(path.join(skill, "SKILL.md"), "---\nname: fixture\n---\n");
    const name = path.basename(skill);
    const sent: unknown[] = [];
    fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
      if (message.type === "user") {
        sent.push((message.message as { content: unknown }).content);
        cli.send({ type: "result", subtype: "success" });
      }
    });
    const driver = new ClaudeCodeDriver(await context({ skillDirectories: [skill] }));
    cleanup.push(() => driver.dispose());
    for (const skills of [[name, "project-skill"], undefined])
      await driver.runTurn({ text: "work", images: [], readOnly: false, ...(skills ? { skills } : {}) }, recordingSink().sink, new AbortController().signal);
    const start = { name: "start", description: "", file: "/game/.claude/skills/start/SKILL.md", userOnly: true };
    const brainstorm = { name: "brainstorm", description: "", file: "/game/.claude/skills/brainstorm/SKILL.md", userOnly: true };
    const image = { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" };
    await driver.runTurn({ text: "Use $brainstorm, then $start a tower game", images: [image], readOnly: false, skills: [name], projectSkills: [brainstorm, start] }, recordingSink().sink, new AbortController().signal);
    for (const text of ["$start", "$start.", "$start, please", "$start: use \"a tower\""])
      await driver.runTurn({ text, images: [], readOnly: false, projectSkills: [start] }, recordingSink().sink, new AbortController().signal);
    expect(sent).toEqual([
      [{ type: "text", text: `Load and follow these Skills before you answer: ohmygame:${name}, project-skill.\n\nwork` }],
      [{ type: "text", text: "work" }],
      // Claude Code starts a project's Skill from a `/name` opening the last block, and only one.
      [
        { type: "text", text: `Load and follow these Skills before you answer: ohmygame:${name}.\nRead and follow these Skill files: /game/.claude/skills/brainstorm/SKILL.md.\n\nUse $brainstorm, then` },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
        { type: "text", text: "/start a tower game" },
      ],
      [{ type: "text", text: "/start" }],
      [{ type: "text", text: "/start" }],
      [{ type: "text", text: "/start please" }],
      [{ type: "text", text: '/start use "a tower"' }],
    ]);
  });

  it("works in the Claude Code mode the person chose and plans in plan mode", async () => {
    const skill = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    cleanup.push(() => rm(skill, { recursive: true, force: true }));
    await writeFile(path.join(skill, "SKILL.md"), "---\nname: fixture\n---\n");
    const modes: unknown[] = [];
    const clis = fakeCli((message, cli) => {
      const request = message.request as Record<string, unknown> | undefined;
      if (request?.subtype === "set_permission_mode") modes.push(request.mode);
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      if (message.type === "user")
        cli.send({ type: "result", subtype: "success" });
    });
    const chosen = [
      "default",
      "acceptEdits",
      "auto",
      "bypassPermissions",
    ] as const;
    for (const permissionMode of chosen) {
      const driver = new ClaudeCodeDriver(
        await context({ permissionMode, skillDirectories: [skill] }),
      );
      cleanup.push(() => driver.dispose());
      for (const readOnly of [false, true, false])
        await driver.runTurn(
          { text: "work", images: [], readOnly },
          recordingSink().sink,
          new AbortController().signal,
        );
    }
    clis.forEach((cli, index) => {
      const args = cli.args;
      expect(args[args.indexOf("--permission-mode") + 1]).toBe(chosen[index]);
      // Planning leaves bypassPermissions and returns, which Claude Code allows only when enabled at launch.
      expect(args.includes("--allow-dangerously-skip-permissions")).toBe(
        chosen[index] === "bypassPermissions",
      );
      // OhMyGame adds no sandbox or permission settings of its own.
      expect(args).not.toContain("--settings");
      // The staged Skills are a working directory, so reading them is not a request outside the project.
      const plugin = args[args.indexOf("--plugin-dir") + 1];
      expect(args[args.indexOf("--add-dir") + 1]).toBe(plugin);
    });
    // Each session plans in Claude Code's plan mode and returns to its own.
    expect(modes).toEqual([
      "plan",
      "default",
      "plan",
      "acceptEdits",
      "plan",
      "auto",
      "plan",
      "bypassPermissions",
    ]);
    expect(clis[0]!.env).not.toHaveProperty("npm_config_cache");
  });

  it("runs sealed with only OhMyGame's tools, its instructions as the system prompt", async () => {
    const skill = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    cleanup.push(() => rm(skill, { recursive: true, force: true }));
    await writeFile(path.join(skill, "SKILL.md"), "---\nname: fixture\n---\n");
    const received: string[] = [];
    const clis = fakeCli((message, cli) => {
      received.push(String((message.request as Record<string, unknown> | undefined)?.subtype ?? message.type));
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: { subtype: "success", request_id: message.request_id, response: {} },
        });
      if (message.type === "user") cli.send({ type: "result", subtype: "success" });
    });
    for (const sealed of [{ ephemeral: true }, {}]) {
      const driver = new ClaudeCodeDriver(
        await context({ sealed, permissionMode: "bypassPermissions", skillDirectories: [skill] }),
      );
      cleanup.push(() => driver.dispose());
      // Started ahead, it is ready before the turn, which then runs in the same process.
      if (sealed.ephemeral) {
        await driver.warm();
        expect(received.at(-1)).toBe("initialize");
      }
      await driver.runTurn(
        { text: "answer", images: [], readOnly: false },
        recordingSink().sink,
        new AbortController().signal,
      );
    }
    for (const [index, cli] of clis.entries()) {
      const args = cli.args;
      const value = (flag: string) => args[args.indexOf(flag) + 1];
      expect(value("--system-prompt")).toBe("Project instructions");
      expect(args).not.toContain("--append-system-prompt");
      expect(value("--tools")).toBe("");
      expect(value("--setting-sources")).toBe("");
      expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--disable-slash-commands"]));
      expect(value("--permission-mode")).toBe("default");
      expect(args).not.toContain("--plugin-dir");
      expect(args).not.toContain("--allow-dangerously-skip-permissions");
      // Only an ephemeral turn leaves no session behind.
      expect(args.includes("--no-session-persistence")).toBe(index === 0);
    }
    expect(clis).toHaveLength(2);
    // Whatever Claude Code would still ask about is refused without asking.
    const sealed = { sealed: {}, permissionMode: "bypassPermissions" } as const;
    expect((await claudeRequest(hook("Bash", { command: "ls" }), false, () => "allow", sealed)).answer).toEqual({
      hookSpecificOutput: expect.objectContaining({ permissionDecision: "deny" }),
    });
    const asked = await claudeRequest(
      { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "bash-1", input: { command: "ls" } },
      false,
      () => "allow",
      sealed,
    );
    expect(asked.answer).toEqual({ behavior: "deny", message: expect.stringContaining("Only the tools OhMyGame provides") });
    expect(asked.asked).toEqual([]);
    expect((await claudeRequest(hook("mcp__ohmygame__echo_tool"), false, () => "allow", sealed)).answer).toEqual({});
  });

  it("follows Claude Code into default mode when the model has no auto mode", async () => {
    const modes: unknown[] = [];
    fakeCli((message, cli) => {
      const request = message.request as Record<string, unknown> | undefined;
      if (request?.subtype === "set_permission_mode") modes.push(request.mode);
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response:
            request?.subtype === "set_permission_mode" && request.mode === "auto"
              ? {
                  subtype: "error",
                  request_id: message.request_id,
                  error:
                    "Cannot set permission mode to auto: auto mode unavailable for this model",
                }
              : {
                  subtype: "success",
                  request_id: message.request_id,
                  response: {},
                },
        });
      if (message.type === "user")
        cli.send({ type: "result", subtype: "success" });
    });
    const driver = new ClaudeCodeDriver(
      await context({ permissionMode: "auto" }),
    );
    cleanup.push(() => driver.dispose());
    for (const readOnly of [true, false, false])
      expect(
        await driver.runTurn(
          { text: "work", images: [], readOnly },
          recordingSink().sink,
          new AbortController().signal,
        ),
      ).toEqual({ status: "completed" });
    // Started for planning in default mode; Claude Code refuses auto for each
    // work turn and stays in default mode, and the turns go on.
    expect(modes).toEqual(["auto", "auto"]);
  });

  it("shows an allowed Claude tool as running until its result, whichever is reported first", async () => {
    for (const hookFirst of [false, true]) {
      const toolUse = {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "m1",
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "ls" },
            },
          ],
        },
      };
      fakeCli((message, cli) => {
        if (message.type === "control_request")
          cli.send({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: message.request_id,
              response: {},
            },
          });
        if (message.type === "user") {
          if (!hookFirst) cli.send(toolUse);
          cli.send({
            type: "control_request",
            request_id: "hook",
            request: {
              subtype: "hook_callback",
              callback_id: "ohmygame-pre-tool",
              tool_use_id: "t1",
              input: {
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                tool_input: { command: "ls" },
              },
            },
          });
        }
        if (
          message.type === "control_response" &&
          (message.response as Record<string, unknown>).request_id === "hook"
        ) {
          if (hookFirst) cli.send(toolUse);
          cli.send({
            type: "user",
            parent_tool_use_id: null,
            message: {
              content: [
                { type: "tool_result", tool_use_id: "t1", content: "a.txt" },
              ],
            },
          });
          cli.send({ type: "result", subtype: "success" });
        }
      });
      const driver = new ClaudeCodeDriver(await context());
      cleanup.push(() => driver.dispose());
      const recorded = recordingSink();
      await driver.runTurn(
        { text: "list", images: [], readOnly: false },
        recorded.sink,
        new AbortController().signal,
      );
      const tool = recorded.calls.filter((call) => call.includes(":t1"));
      expect(tool.at(-1)).toBe("toolResult:t1:false");
      // An early start for a call not yet reported is ignored by the recorder; the replay counts.
      expect(tool.lastIndexOf("toolStarted:t1")).toBeGreaterThan(
        tool.findIndex((call) => call.startsWith("toolCall:t1")),
      );
    }
  });

  it.each([
    ["was interrupted", { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" }],
    ["finished as it was stopped", { subtype: "success", is_error: false }],
  ])("continues in the same Claude Code process after a turn that %s", async (_name, ending) => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const users: Array<Record<string, unknown>> = [];
    const clis = fakeCli((message, cli) => {
      if (message.type === "control_request") {
        cli.send({
          type: "control_response",
          response: { subtype: "success", request_id: message.request_id, response: {} },
        });
        if ((message.request as { subtype?: string } | undefined)?.subtype === "interrupt")
          cli.send({ type: "result", ...ending });
      }
      if (message.type === "user") {
        users.push(message);
        if (users.length === 1) {
          cli.send({ type: "system", subtype: "init", session_id: "claude-1" });
          started();
        } else cli.send({ type: "result", subtype: "success" });
      }
    });
    const ctx = await context();
    const sessionManager = SessionManager.inMemory(ctx.workspacePath);
    const session = new NativeCodingSession({
      runtime: "claude-code-cli",
      model: "sonnet",
      sessionManager,
      toolNames: [],
      createDriver: () => new ClaudeCodeDriver(ctx),
      requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async () => "deny",
    });
    cleanup.push(() => session.dispose());

    const run = session.prompt("wait");
    await ready;
    await session.abort();
    await run;
    await session.prompt("carry on");

    expect(clis).toHaveLength(1);
    expect(clis[0]!.exited).toBeFalsy();
    const text = JSON.stringify(users[1]);
    expect(text).toContain("stopped the previous turn");
    expect(text).toContain("carry on");
    expect(text).not.toContain("conversation-handoff");
  });

  it.each([
    ["ran out of quota", { subtype: "success", is_error: true, result: "You've hit your session limit" }],
    ["reported an error", { subtype: "error_during_execution", is_error: true, errors: ["Usage limit reached"] }],
  ])("rebuilds the context when a stopped turn %s instead", async (_name, ending) => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const clis = fakeCli((message, cli) => {
      if (message.type === "control_request") {
        cli.send({
          type: "control_response",
          response: { subtype: "success", request_id: message.request_id, response: {} },
        });
        if ((message.request as { subtype?: string } | undefined)?.subtype === "interrupt")
          cli.send({ type: "result", ...ending });
      }
      if (message.type === "user") {
        cli.send({ type: "system", subtype: "init", session_id: "claude-1" });
        started();
      }
    });
    const ctx = await context();
    const sessionManager = SessionManager.inMemory(ctx.workspacePath);
    const session = new NativeCodingSession({
      runtime: "claude-code-cli",
      model: "sonnet",
      sessionManager,
      toolNames: [],
      createDriver: () => new ClaudeCodeDriver(ctx),
      requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async () => "deny",
    });
    cleanup.push(() => session.dispose());

    const run = session.prompt("wait");
    await ready;
    await session.abort();
    await run;

    expect(latestNativeSession(sessionManager.getBranch(), "claude-code-cli")).toBeUndefined();
    expect(clis[0]!.exited).toBe(true);
  });

  it("treats a missing session as expired when the process it continues was restarted", async () => {
    const clis = fakeCli((message, cli) => {
      if (message.type !== "user") {
        if (message.type === "control_request")
          cli.send({
            type: "control_response",
            response: { subtype: "success", request_id: message.request_id, response: {} },
          });
        return;
      }
      if (clis.length === 1) {
        cli.send({ type: "system", subtype: "init", session_id: "claude-1" });
        cli.send({ type: "result", subtype: "success" });
      } else {
        cli.send({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: claude-1"] });
      }
    });
    const driver = new ClaudeCodeDriver(await context());
    cleanup.push(() => driver.dispose());
    const run = (text: string) =>
      driver.runTurn({ text, images: [], readOnly: false }, recordingSink().sink, new AbortController().signal);

    await expect(run("first")).resolves.toEqual({ status: "completed" });
    clis[0]!.exit(0);
    await expect(run("second")).rejects.toBeInstanceOf(NativeSessionExpiredError);
    expect(clis[1]!.args).toContain("--resume");
  });

  it("stops a native process when interrupt is acknowledged without a terminal result", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const clis = fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      if (message.type === "user") started();
    });
    const ctx = await context();
    const session = new NativeCodingSession({
      runtime: "claude-code-cli",
      model: "sonnet",
      sessionManager: SessionManager.inMemory(ctx.workspacePath),
      toolNames: [],
      cancellationTimeoutMs: 10,
      createDriver: () => new ClaudeCodeDriver(ctx),
      requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async () => "deny",
    });
    cleanup.push(() => session.dispose());
    const run = session.prompt("wait");
    await ready;
    await session.abort();
    await run;
    expect(clis[0]!.exited).toBe(true);
  });

  it("does not send input after cancellation during initialize", async () => {
    let spawned!: () => void;
    const ready = new Promise<void>((resolve) => {
      spawned = resolve;
    });
    const users: unknown[] = [];
    fakeCli((message) => {
      if (message.type === "spawned") spawned();
      if (message.type === "user") users.push(message);
    });
    const ctx = await context();
    const session = new NativeCodingSession({
      runtime: "claude-code-cli",
      model: "sonnet",
      sessionManager: SessionManager.inMemory(ctx.workspacePath),
      toolNames: [],
      cancellationTimeoutMs: 10,
      createDriver: () => new ClaudeCodeDriver(ctx),
      requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async () => "deny",
    });
    cleanup.push(() => session.dispose());
    const run = session.prompt("cancel during startup");
    await ready;
    await session.abort();
    await run;
    expect(users).toEqual([]);
  });

  it("forwards a native effort without filtering it through a hard-coded Pi enum", async () => {
    const clis = fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      if (message.type === "user")
        cli.send({ type: "result", subtype: "success" });
    });
    const driver = new ClaudeCodeDriver(
      await context({ reasoningLevel: "custom-effort", fastMode: true }),
    );
    cleanup.push(() => driver.dispose());
    await driver.runTurn(
      { text: "go", images: [], readOnly: false },
      recordingSink().sink,
      new AbortController().signal,
    );
    expect(clis[0]!.args).toEqual(
      expect.arrayContaining(["--effort", "custom-effort", "--settings", '{"fastMode":true}']),
    );
  });

  it("does not launch any CLI for an already aborted turn", async () => {
    const clis = fakeCli(() => {});
    const ctx = await context();
    const controller = new AbortController();
    controller.abort();
    for (const Driver of [ClaudeCodeDriver, CodexDriver, OpenCodeDriver]) {
      const driver = new Driver(ctx);
      expect(
        await driver.runTurn(
          { text: "cancelled", images: [], readOnly: false },
          recordingSink().sink,
          controller.signal,
        ),
      ).toEqual({ status: "aborted" });
      await driver.dispose();
    }
    expect(clis).toEqual([]);
  });
  it("streams a turn, answers OhMyGame's tools over its pipe and asks what Claude Code asks", async () => {
    const pending = new Map<
      string,
      (response: Record<string, unknown>) => void
    >();
    let next = 0;
    const ask = (cli: FakeCli, request: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = `cli-${++next}`;
        pending.set(id, resolve);
        cli.send({ type: "control_request", request_id: id, request });
      });
    const clis = fakeCli(async (message, cli) => {
      if (message.type === "control_response") {
        const response = message.response as {
          request_id: string;
          response?: Record<string, unknown>;
        };
        pending.get(response.request_id)?.(response.response ?? {});
        return;
      }
      if (message.type === "control_request") {
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
        return;
      }
      if (message.type !== "user") return;
      cli.send({
        type: "system",
        subtype: "init",
        session_id: "claude-session-1",
      });
      cli.send({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "message_start", message: { id: "m1" } },
      });
      cli.send({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      });
      cli.send({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Checking" },
        },
      });
      cli.send({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_stop", index: 0 },
      });
      cli.send({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "m1",
          content: [
            { type: "text", text: "Checking" },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "mcp__ohmygame__echo_tool",
              input: { value: "x" },
            },
            {
              type: "tool_use",
              id: "toolu_2",
              name: "Bash",
              input: { command: "git push" },
            },
            {
              type: "tool_use",
              id: "toolu_3",
              name: "ToolSearch",
              input: { query: "select:x" },
            },
            // The plan Claude Code proposes is shown as the turn's plan, not as a tool.
            {
              type: "tool_use",
              id: "toolu_4",
              name: "ExitPlanMode",
              input: { plan: "# Plan" },
            },
          ],
        },
      });
      // OhMyGame's own tool needs no permission and runs in the daemon.
      expect(
        await ask(cli, {
          subtype: "can_use_tool",
          tool_name: "mcp__ohmygame__echo_tool",
          mcp_server: { name: "ohmygame" },
          input: { value: "x" },
          tool_use_id: "toolu_1",
        }),
      ).toMatchObject({ behavior: "allow" });
      const mcp = await ask(cli, {
        subtype: "mcp_message",
        server_name: "ohmygame",
        message: {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "echo_tool",
            arguments: { value: "x" },
            _meta: { "claudecode/toolUseId": "toolu_1" },
          },
        },
      });
      expect(mcp).toEqual({
        mcp_response: {
          jsonrpc: "2.0",
          id: 7,
          result: { content: [{ type: "text", text: "echo x" }] },
        },
      });
      // Claude Code runs an MCP tool beside others only if it is marked read-only.
      const listed = await ask(cli, {
        subtype: "mcp_message",
        server_name: "ohmygame",
        message: { jsonrpc: "2.0", id: 8, method: "tools/list" },
      });
      expect(
        (listed.mcp_response as { result: { tools: Array<{ name: string; annotations?: unknown }> } }).result.tools
          .map((tool) => [tool.name, tool.annotations]),
      ).toEqual([
        ["echo_tool", undefined],
        ["generate_audio", { readOnlyHint: true }],
      ]);
      cli.send({
        type: "user",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [{ type: "text", text: "echo x" }],
            },
          ],
        },
      });
      expect(
        await ask(cli, {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "git push" },
          tool_use_id: "toolu_2",
        }),
      ).toMatchObject({ behavior: "deny" });
      cli.send({
        type: "user",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_2",
              content: "The user did not allow this.",
              is_error: true,
            },
          ],
        },
      });
      cli.send({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "m2",
          content: [{ type: "text", text: "Done" }],
          // The last request; the result below adds up both of the turn's requests.
          usage: {
            input_tokens: 4,
            output_tokens: 5,
            cache_read_input_tokens: 96,
            cache_creation_input_tokens: 0,
          },
        },
      });
      cli.send({
        type: "result",
        subtype: "success",
        is_error: false,
        usage: {
          input_tokens: 14,
          output_tokens: 9,
          cache_read_input_tokens: 186,
          cache_creation_input_tokens: 0,
        },
        modelUsage: { sonnet: { contextWindow: 200_000 } },
      });
    });
    const driverContext = await context();
    const tool = (name: string) => defineTool({
      name,
      label: name,
      description: "Echo a value",
      parameters: Type.Object({ value: Type.String() }),
      execute: async (_id, input) => ({ content: [{ type: "text", text: `echo ${input.value}` }], details: { artifact: { type: "image", path: "art.png", mediaType: "image/png" } } }),
    });
    driverContext.bridge = new ToolBridge([tool("echo_tool"), tool("generate_audio")] as never);
    const driver = new ClaudeCodeDriver(driverContext);
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    const outcome = await driver.runTurn(
      { text: "go", images: [], readOnly: false },
      recorded.sink,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: "completed" });
    const args = clis[0]!.args;
    expect(args).toEqual(
      expect.arrayContaining([
        "--permission-prompt-tool",
        "stdio",
        "--model",
        "sonnet",
        "--effort",
        "high",
        "--disallowedTools",
        "mcp__ohmygame-studio",
        "--append-system-prompt",
        "Project instructions",
      ]),
    );
    expect(args).not.toContain("--setting-sources");
    expect(args).not.toContain("--strict-mcp-config");
    expect(args).toContain("--session-id");
    // Claude Code's own permission rules and sandbox settings apply, not OhMyGame's.
    expect(args).not.toContain("--settings");
    // Work that reports after the turn's result would have no turn to land in.
    expect(clis[0]!.env).toMatchObject({
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_CRON: "1",
    });
    // The turn's total, under the one model the agent reports.
    expect(recorded.spent).toEqual(["14:9:186:0:sonnet"]);
    expect(recorded.sessionId()).toBe("claude-session-1");
    expect(recorded.calls).toEqual([
      "text:m1:0:Checking",
      "textDone:m1:0",
      'toolCall:toolu_1:echo_tool:{"value":"x"}',
      'toolCall:toolu_2:bash:{"command":"git push"}',
      "proposedPlan:toolu_4:# Plan",
      "toolResult:toolu_1:false",
      "toolResult:toolu_2:true",
      "textDone:m2:0:Done",
      "usage:4:5:200000:100",
    ]);
    // The record keeps the tool's own result, with its artifact, rather than MCP's text.
    expect(recorded.results.get("toolu_1")?.result.details).toEqual({
      artifact: { type: "image", path: "art.png", mediaType: "image/png" },
    });
    expect(recorded.asked).toEqual([
      expect.objectContaining({
        kind: "command",
        tool: "Bash",
        command: "git push",
      }),
    ]);
  });

  it("resumes the session it was given and reports a CLI that exits mid-turn", async () => {
    const clis = fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      if (message.type === "user") setTimeout(() => cli.exit(1), 5);
    });
    const driver = new ClaudeCodeDriver(
      await context({ resume: "earlier-session" }),
    );
    cleanup.push(() => driver.dispose());
    const outcome = await driver.runTurn(
      { text: "go", images: [], readOnly: true },
      recordingSink().sink,
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Claude Code exited with code 1"),
    });
    expect(clis[0]!.args).toEqual(
      expect.arrayContaining([
        "--resume",
        "earlier-session",
        "--permission-mode",
        "plan",
      ]),
    );
    expect(clis[0]!.args).not.toContain("--strict-mcp-config");
    // The person's own configuration may connect Claude Code to OhMyGame from outside.
    expect(clis[0]!.args).toEqual(
      expect.arrayContaining(["--disallowedTools", "mcp__ohmygame-studio"]),
    );
  });

  it.each([false, true])("forwards Claude Code retries without treating an error assistant as recovery (failed: %s)", async (failed) => {
    fakeCli((message, cli) => {
      if (message.type === "control_request")
        cli.send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
      if (message.type === "user") {
        cli.send({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 5, retry_delay_ms: 1200, error: "overloaded" });
        if (failed) cli.send({
          type: "assistant",
          error: "server_error",
          parent_tool_use_id: null,
          message: { content: [{ type: "text", text: "API Error: 529" }] },
        });
        else cli.send({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } });
        cli.send({ type: "result", subtype: "success", is_error: failed, result: failed ? "API Error: 529" : "" });
      }
    });
    const driver = new ClaudeCodeDriver(await context());
    cleanup.push(() => driver.dispose());
    const { sink } = recordingSink();
    sink.retryStart = vi.fn();
    sink.retryRecovered = vi.fn();
    expect(await driver.runTurn({ text: "retry", images: [], readOnly: false }, sink, new AbortController().signal))
      .toEqual(failed ? { status: "failed", error: "API Error: 529" } : { status: "completed" });
    expect(sink.retryStart).toHaveBeenCalledExactlyOnceWith({ attempt: 2, maxAttempts: 5, delayMs: 1200, errorMessage: "overloaded" });
    expect(sink.retryRecovered).toHaveBeenCalledTimes(failed ? 0 : 1);
  });
});

/** The filesystem of each permission profile Codex is started with. */
describe("Codex adapter", () => {
  const generatedPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

  it.each(["stop", "failed", "rejected", "exit", "exit-before-start", "stop-then-rejected", "forced"] as const)(
    "continues the native thread after %s unless stopping had to be forced",
    async (ending) => {
      const stops = ending === "stop" || ending === "stop-then-rejected" || ending === "forced";
      const unconfirmed = ending === "rejected" || ending === "exit-before-start";
      const requests: Array<{ method: string; params: Record<string, any> }> = [];
      let threads = 0;
      let turns = 0;
      const clis = fakeCli((message, cli) => {
        if (typeof message.method !== "string" || message.id === undefined) return;
        const params = message.params as Record<string, any>;
        requests.push({ method: message.method, params });
        const reply = (result: unknown) => cli.send({ id: message.id, result });
        if (message.method === "thread/start" || message.method === "thread/resume") {
          const id = message.method === "thread/start" ? `thread-${++threads}` : params.threadId;
          return reply({ thread: { id }, activePermissionProfile: { id: params.permissions } });
        }
        if (message.method === "turn/interrupt") {
          reply({});
          if (ending !== "forced") cli.send({ method: "turn/completed", params: {
            threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" },
          } });
          return;
        }
        if (message.method !== "turn/start") return reply({});
        const id = `turn-${++turns}`;
        if ((turns === 1 && ending === "rejected") || (turns === 2 && ending === "stop-then-rejected"))
          return cli.send({ id: message.id, error: { code: -32602, message: "Model temporarily unavailable" } });
        if (turns === 1 && ending === "exit-before-start") return cli.exit(1);
        reply({ turn: { id } });
        if (turns === 1 && stops) return;
        if (turns === 1 && ending === "exit") return cli.exit(1);
        cli.send({ method: "turn/completed", params: {
          threadId: params.threadId,
          turn: turns === 1 ? { id, status: "failed", error: { message: "Rate limit exceeded" } }
            : { id, status: "completed" },
        } });
      });
      const ctx = await context();
      const manager = SessionManager.inMemory(ctx.workspacePath);
      const createSession = () => new NativeCodingSession({
        runtime: "codex-cli", model: "gpt-test", sessionManager: manager, toolNames: [],
        cancellationTimeoutMs: ending === "forced" ? 1 : undefined,
        createDriver: (resume) => new CodexDriver({ ...ctx, resume }),
        requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async () => "deny",
      });
      const session = createSession();
      cleanup.push(() => session.dispose());
      const first = session.prompt("Keep the original character and make the film", unconfirmed
        ? { images: [{ type: "image", mimeType: "image/png", data: generatedPng }] }
        : undefined);
      if (stops) {
        await vi.waitFor(() => expect(turns).toBe(1));
        await session.abort();
      }
      await first;
      if (ending === "stop-then-rejected") await session.prompt("Use the revised storyboard");
      const state = latestNativeSession(manager.getBranch(), "codex-cli");
      if (ending === "forced") expect(state).toBeUndefined();
      else expect(state).toMatchObject({ sessionId: "thread-1", ...(stops ? { interrupted: true } : {}) });
      // Reopening must preserve the marker as well as continuing in memory.
      await session.dispose();
      const reopened = createSession();
      cleanup.push(() => reopened.dispose());
      await reopened.prompt("Continue");
      expect(latestNativeSession(manager.getBranch(), "codex-cli")?.pendingUserMessageId).toBeUndefined();
      const input = requests.filter((request) => request.method === "turn/start").at(-1)!.params;
      expect(input.threadId).toBe(ending === "forced" ? "thread-2" : "thread-1");
      const wire = JSON.stringify(input.input);
      expect(wire.includes("<conversation-handoff>")).toBe(ending === "forced");
      expect(wire.includes("stopped the previous turn on purpose")).toBe(stops && ending !== "forced");
      if (ending === "stop-then-rejected") expect(wire).toContain("Use the revised storyboard");
      if (unconfirmed) {
        expect(wire).toContain("Keep the original character and make the film");
        expect(input.input).toContainEqual({ type: "image", url: `data:image/png;base64,${generatedPng}` });
      }
      expect(threads).toBe(ending === "forced" ? 2 : 1);
      expect(clis.length).toBeGreaterThan(1);
    },
  );

  it("isolates late notifications, tools and approvals while the next turn is starting", async () => {
    let turn = 0;
    let secondRpc: unknown;
    const answers = new Map<unknown, Record<string, any>>();
    const clis = fakeCli((message, cli) => {
      if (message.method === undefined && message.id !== undefined) { answers.set(message.id, message); return; }
      if (message.id === undefined) return;
      const params = message.params as Record<string, unknown>;
      if (message.method === "thread/start" || message.method === "thread/resume")
        return cli.send({ id: message.id, result: {
          thread: { id: "thread-1" }, activePermissionProfile: { id: params.permissions },
        } });
      if (message.method === "turn/start") {
        if (++turn === 2) { secondRpc = message.id; return; }
        cli.send({ id: message.id, result: { turn: { id: "turn-1" } } });
        cli.send({ method: "turn/completed", params: {
          threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" },
        } });
        return;
      }
      cli.send({ id: message.id, result: {} });
    });
    const ctx = await context();
    const call = vi.spyOn(ctx.bridge, "call");
    const driver = new CodexDriver(ctx);
    cleanup.push(() => driver.dispose());
    expect(await driver.runTurn({ text: "first", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal))
      .toEqual({ status: "aborted", resumable: true });
    const recorded = recordingSink();
    const next = driver.runTurn({ text: "continue", images: [], readOnly: false }, recorded.sink, new AbortController().signal);
    await vi.waitFor(() => expect(secondRpc).toBeDefined());
    const cli = clis[0]!;
    const notify = (method: string, params: Record<string, unknown>) => cli.send({ method, params });
    // These arrive before the RPC response can identify the new turn.
    for (const ids of [
      { threadId: "thread-1", turnId: "turn-1" },
      { threadId: "another-thread", turnId: "turn-2" },
      { threadId: "thread-1", turnId: "unknown-old-turn" },
    ]) {
      notify("item/agentMessage/delta", { ...ids, itemId: "old", delta: "stale text" });
      notify("item/completed", { ...ids, item: { id: "old", type: "commandExecution", aggregatedOutput: "stale output" } });
      notify("thread/tokenUsage/updated", { ...ids, tokenUsage: { total: { inputTokens: 9000 }, last: { inputTokens: 9000 } } });
      notify("error", { ...ids, error: { message: "stale error" } });
      notify("turn/completed", { threadId: ids.threadId, turn: { id: ids.turnId, status: "failed" } });
      cli.send({ id: `tool-${ids.threadId}-${ids.turnId}`, method: "item/tool/call", params: {
        ...ids, callId: "old-tool", tool: "echo_tool", arguments: { value: "stale" },
      } });
      cli.send({ id: `approval-${ids.threadId}-${ids.turnId}`, method: "item/commandExecution/requestApproval", params: {
        ...ids, itemId: "old-approval", command: "stale command",
      } });
    }
    const ids = { threadId: "thread-1", turnId: "turn-2" };
    notify("item/agentMessage/delta", { ...ids, itemId: "current", delta: "current text" });
    cli.send({ id: secondRpc, result: { turn: { id: "turn-2" } } });
    await vi.waitFor(() => expect(answers.size).toBe(6));
    expect([...answers].filter(([id]) => String(id).startsWith("tool-")).every(([, answer]) => answer.error)).toBe(true);
    expect(recorded.calls).toEqual(["text:current:current text"]);
    expect(recorded.asked).toEqual([]);
    expect(call).not.toHaveBeenCalled();
    // An old terminal event after identification must not finish the new turn either.
    notify("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } });
    notify("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "completed" } });
    expect(await next).toEqual({ status: "completed" });
  });

  it("does not carry a late bridged tool result into the next turn", async () => {
    let turn = 0;
    let answer: Record<string, any> | undefined;
    const clis = fakeCli((message, cli) => {
      if (message.id === "late-tool") { answer = message; return; }
      if (message.id === undefined) return;
      const params = message.params as Record<string, unknown>;
      cli.send({ id: message.id, result: message.method === "thread/start" || message.method === "thread/resume"
        ? { thread: { id: "thread-1" }, activePermissionProfile: { id: params.permissions } }
        : message.method === "turn/start" ? { turn: { id: `turn-${++turn}` } } : {} });
    });
    const ctx = await context();
    let finish!: (value: { result: NativeToolResult; isError: boolean }) => void;
    const call = vi.spyOn(ctx.bridge, "call").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const driver = new CodexDriver(ctx);
    cleanup.push(() => driver.dispose());
    const controller = new AbortController();
    const first = driver.runTurn({ text: "first", images: [], readOnly: false }, recordingSink().sink, controller.signal);
    await vi.waitFor(() => expect(turn).toBe(1));
    const cli = clis[0]!;
    cli.send({ id: "late-tool", method: "item/tool/call", params: {
      threadId: "thread-1", turnId: "turn-1", callId: "shared-id", tool: "echo_tool", arguments: { value: "old" },
    } });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    controller.abort();
    cli.send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } });
    expect(await first).toEqual({ status: "aborted", resumable: true });
    const recorded = recordingSink();
    const second = driver.runTurn({ text: "next", images: [], readOnly: false }, recorded.sink, new AbortController().signal);
    await vi.waitFor(() => expect(turn).toBe(2));
    finish({ result: { content: [{ type: "text", text: "stale tool output" }] }, isError: false });
    await vi.waitFor(() => expect(answer?.error).toBeDefined());
    cli.send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-2", item: {
      type: "dynamicToolCall", id: "shared-id", success: true, contentItems: [{ type: "inputText", text: "current tool output" }],
    } } });
    cli.send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-2", status: "completed" } } });
    expect(await second).toEqual({ status: "completed" });
    expect(recorded.results.get("shared-id")?.result.content).toEqual([{ type: "text", text: "current tool output" }]);
  });

  function imageCli(item: Record<string, unknown>, options: { started?: boolean; duplicate?: boolean } = {}) {
    return fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined) return;
      const params = message.params as Record<string, unknown>;
      cli.send({ id: message.id, result: message.method === "thread/start"
        ? { thread: { id: "image-thread" }, activePermissionProfile: { id: params.permissions } }
        : message.method === "turn/start" ? { turn: { id: "turn-1" } } : {} });
      if (message.method !== "turn/start") return;
      setTimeout(() => {
        if (options.started) cli.send({ method: "item/started", params: { threadId: "image-thread", turnId: "turn-1", item: { ...item, status: "inProgress", result: "" } } });
        cli.send({ method: "item/completed", params: { threadId: "image-thread", turnId: "turn-1", item } });
        if (options.duplicate) cli.send({ method: "item/completed", params: { threadId: "image-thread", turnId: "turn-1", item } });
        cli.send({ method: "item/completed", params: { threadId: "image-thread", turnId: "turn-1", item: { type: "agentMessage", id: "final", text: "Here is your cat." } } });
        cli.send({ method: "turn/completed", params: { threadId: "image-thread", turn: { id: "turn-1", status: "completed" } } });
      });
    });
  }

  it.each([true, false])("delivers native images once and waits for project import (started=%s)", async (started) => {
    imageCli({ type: "imageGeneration", id: "cat", status: "completed", revisedPrompt: "Orange cat", result: generatedPng }, { started, duplicate: true });
    let finish!: (path: string) => void;
    let markImportStarted!: () => void;
    const importStarted = new Promise<void>((resolve) => { markImportStarted = resolve; });
    const saveGeneratedImage = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; markImportStarted(); }));
    const driver = new CodexDriver(await context({ saveGeneratedImage }));
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    let completed = false;
    const run = driver.runTurn({ text: "cat", images: [], readOnly: false }, recorded.sink, new AbortController().signal)
      .then((outcome) => { completed = true; return outcome; });
    await importStarted;
    expect(saveGeneratedImage).toHaveBeenCalledTimes(1);
    expect(completed).toBe(false);
    expect(saveGeneratedImage).toHaveBeenCalledWith(expect.stringMatching(/^codex-[a-f0-9]{24}\.png$/), Buffer.from(generatedPng, "base64"), "Orange cat");
    finish("assets/generated/cat.png");
    expect(await run).toEqual({ status: "completed" });
    expect(recorded.results.get("cat")).toMatchObject({ isError: false, result: {
      details: { artifact: { type: "image", path: "assets/generated/cat.png", mediaType: "image/png" } },
    } });
    expect(recorded.calls.filter((call) => call.startsWith("toolResult:cat:"))).toHaveLength(1);
  });

  it("sends each named Skill as Codex's own Skill item, and asks in words for one it was not given", async () => {
    const skill = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    cleanup.push(() => rm(skill, { recursive: true, force: true }));
    await writeFile(path.join(skill, "SKILL.md"), "---\nname: fixture\n---\n");
    let input: unknown;
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined) return;
      const params = message.params as Record<string, unknown>;
      cli.send({ id: message.id, result: message.method === "thread/start"
        ? { thread: { id: "skill-thread" }, activePermissionProfile: { id: params.permissions } }
        : message.method === "turn/start" ? { turn: { id: "turn-1" } } : {} });
      if (message.method !== "turn/start") return;
      input = params.input;
      setTimeout(() => cli.send({ method: "turn/completed", params: { threadId: "skill-thread", turn: { id: "turn-1", status: "completed" } } }));
    });
    const ctx = await context({ skillDirectories: [skill] });
    const driver = new CodexDriver(ctx);
    cleanup.push(() => driver.dispose());
    const name = path.basename(skill);
    const own = { name: "start", description: "", file: "/game/.agents/skills/start/SKILL.md", userOnly: false };
    await driver.runTurn({ text: "work", images: [], readOnly: false, skills: [name, "elsewhere"], projectSkills: [own] }, recordingSink().sink, new AbortController().signal);
    expect(input).toEqual([
      { type: "text", text: "Load and follow these Skills before you answer: elsewhere.\n\nwork", text_elements: [] },
      { type: "skill", name, path: path.join(stagedSkillsRoot("codex-cli", ctx.privateDirectory), name, "SKILL.md") },
      { type: "skill", name: "start", path: "/game/.agents/skills/start/SKILL.md" },
    ]);
  });

  it.each([
    { message: "Reconnecting... 2/5", counts: { attempt: 2, maxAttempts: 5 }, failed: false },
    { message: "Reconnecting... waiting for network", counts: {}, failed: false },
    { message: "Connection refused", counts: {}, failed: true },
  ])("forwards Codex notification: $message", async ({ message, counts, failed }) => {
    let endTurn!: () => void;
    fakeCli((request, cli) => {
      if (typeof request.method !== "string" || request.id === undefined) return;
      const params = (request.params ?? {}) as Record<string, unknown>;
      const route = { threadId: "retry-thread", turnId: "retry-turn" };
      cli.send({ id: request.id, result: request.method === "thread/start"
        ? { thread: { id: route.threadId }, activePermissionProfile: { id: params.permissions } }
        : request.method === "turn/start" ? { turn: { id: route.turnId } } : {} });
      if (request.method !== "turn/start") return;
      endTurn = () => cli.send({ method: "turn/completed", params: {
        threadId: route.threadId,
        turn: { id: route.turnId, status: failed ? "failed" : "completed" },
      } });
      cli.send({ method: "error", params: { ...route, error: { message }, willRetry: !failed } });
      if (!failed) cli.send({ method: "item/agentMessage/delta", params: { ...route, itemId: "answer", delta: "ok" } });
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    const { sink } = recordingSink();
    sink.error = vi.fn();
    sink.retryStart = vi.fn();
    sink.retryRecovered = vi.fn();
    const run = driver.runTurn({ text: "retry", images: [], readOnly: false }, sink, new AbortController().signal);
    if (failed) {
      await vi.waitFor(() => expect(sink.error).toHaveBeenCalledExactlyOnceWith(message));
      expect(sink.retryStart).not.toHaveBeenCalled();
      expect(sink.retryRecovered).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(sink.retryRecovered).toHaveBeenCalledTimes(1));
      expect(sink.retryStart).toHaveBeenCalledExactlyOnceWith({ ...counts, errorMessage: message });
      expect(sink.error).not.toHaveBeenCalled();
    }
    endTurn();
    expect(await run).toEqual(failed ? { status: "failed", error: message, resumable: true } : { status: "completed" });
  });

  it.each(["failed", "invalid", "save", "planning"])("surfaces %s native image delivery failures", async (failure) => {
    imageCli({ type: "imageGeneration", id: "cat", status: failure === "failed" ? "failed" : "completed", result: failure === "invalid" ? "not-an-image" : generatedPng });
    const saveGeneratedImage = vi.fn(async () => {
      if (failure === "save") throw new Error("disk full");
      return "assets/generated/cat.png";
    });
    const driver = new CodexDriver(await context({ saveGeneratedImage }));
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    expect(await driver.runTurn({ text: "cat", images: [], readOnly: failure === "planning" }, recorded.sink, new AbortController().signal))
      .toMatchObject({ status: "failed", error: expect.stringContaining("Codex image could not be delivered") });
    expect(recorded.results.get("cat")?.isError).toBe(true);
    if (failure !== "save") expect(saveGeneratedImage).not.toHaveBeenCalled();
  });

  it("does not publish a late image result after cancellation", async () => {
    imageCli({ type: "imageGeneration", id: "cat", status: "completed", result: generatedPng });
    let finish!: (path: string) => void;
    let markImportStarted!: () => void;
    const importStarted = new Promise<void>((resolve) => { markImportStarted = resolve; });
    const saveGeneratedImage = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; markImportStarted(); }));
    const driver = new CodexDriver(await context({ saveGeneratedImage }));
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    const abort = new AbortController();
    const run = driver.runTurn({ text: "cat", images: [], readOnly: false }, recorded.sink, abort.signal);
    await importStarted;
    expect(saveGeneratedImage).toHaveBeenCalledTimes(1);
    abort.abort();
    finish("assets/generated/cat.png");
    expect(await run).toEqual({ status: "aborted", resumable: true });
    expect(recorded.results.size).toBe(0);
  });

  it("retains the project artifact across a transcript reopen without storing image Base64", async () => {
    imageCli({ type: "imageGeneration", id: "cat", status: "completed", result: generatedPng });
    const ctx = await context();
    const savedPath = path.join(ctx.privateDirectory, "cat.png");
    ctx.saveGeneratedImage = async (_name, bytes) => {
      await writeFile(savedPath, bytes);
      return "assets/generated/cat.png";
    };
    const manager = SessionManager.create(ctx.workspacePath, ctx.privateDirectory);
    const session = new NativeCodingSession({
      runtime: "codex-cli", model: "gpt-test", sessionManager: manager, toolNames: [],
      createDriver: () => new CodexDriver(ctx), requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async () => "deny",
    });
    cleanup.push(() => session.dispose());
    await session.prompt("Generate a cat");
    expect(await readFile(savedPath)).toEqual(Buffer.from(generatedPng, "base64"));
    const transcript = await readFile(manager.getSessionFile()!, "utf8");
    expect(transcript).not.toContain(generatedPng);
    const reopened = SessionManager.open(manager.getSessionFile()!);
    expect(conversationItems(reopened.getBranch())).toContainEqual(expect.objectContaining({
      type: "dynamicToolCall", tool: "generate_image", status: "completed",
      artifact: { type: "image", path: "assets/generated/cat.png", mediaType: "image/png" },
    }));
  });

  it.each([false, true])(
    "checks the probe permission profile before offering models (ignored=%s)",
    async (failure) => {
      const messages: Array<Record<string, any>> = [];
      fakeCli((message, cli) => {
        if (typeof message.method !== "string" || message.id === undefined)
          return;
        messages.push(message);
        const params = message.params as Record<string, any>;
        cli.send({
          id: message.id,
          result:
            message.method === "thread/start"
              ? {
                  thread: { id: "probe" },
                  // An older CLI starts the thread without the named profile.
                  ...(failure
                    ? {}
                    : { activePermissionProfile: { id: params.permissions } }),
                }
              : message.method === "model/list"
                ? { data: [{ id: "fixture-model" }] }
                : {},
        });
      });
      // Version and sign-in do not use the app-server transport under test.
      vi.spyOn(discovery, "probeVersion").mockResolvedValue("0.164.0");
      vi.spyOn(discovery, "probeAuth").mockResolvedValue({
        status: "signed-in",
        billing: "subscription",
      });
      const ctx = await context();
      const service = new AgentRuntimeService(
        ctx.privateDirectory,
        () => undefined,
      );
      cleanup.push(() => service.close());
      await service.load();
      const status = await service.update("codex-cli", {
        enabled: true,
        binaryPath: process.execPath,
      });
      const start = messages.find(
        (message) => message.method === "thread/start",
      )!;
      expect(start.params).toMatchObject({
        ephemeral: true,
        approvalPolicy: "never",
        permissions: ":read-only",
      });
      if (failure) {
        expect(status.diagnostics).toEqual([
          expect.objectContaining({
            code: "runtime-incompatible",
            capability: "permissions / activePermissionProfile",
          }),
        ]);
        expect((await service.models()).models).toEqual([]);
        expect(messages.map((message) => message.method)).not.toContain(
          "model/list",
        );
      } else {
        expect(status.diagnostics).toEqual([]);
        expect(await service.model("codex-cli", "fixture-model")).toBeDefined();
        expect(messages.map((message) => message.method)).toContain(
          "model/list",
        );
      }
      expect(messages.map((message) => message.method)).not.toContain(
        "turn/start",
      );
    },
  );

  it("fails before sending input when the CLI ignores named permission profiles", async () => {
    const methods: string[] = [];
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      methods.push(message.method);
      cli.send({
        id: message.id,
        result:
          message.method === "thread/start"
            ? { thread: { id: "old-thread" } }
            : {},
      });
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    expect(
      await driver.runTurn(
        { text: "must not send", images: [], readOnly: false },
        recordingSink().sink,
        new AbortController().signal,
      ),
    ).toMatchObject({
      status: "failed",
      error: expect.stringContaining(":workspace permission profile"),
    });
    expect(methods).not.toContain("turn/start");
  });

  it("registers every OhMyGame tool when a thread starts in planning, so later turns can use them", async () => {
    const threads: Array<Record<string, unknown>> = [];
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      const params = message.params as Record<string, unknown>;
      const routing = { threadId: "thread-1", turnId: `turn-${String(message.id)}` };
      if (message.method === "thread/start") threads.push(params);
      cli.send({
        id: message.id,
        result:
          message.method === "thread/start" ||
          message.method === "thread/resume"
            ? {
                thread: { id: "thread-1" },
                activePermissionProfile: { id: params.permissions },
              }
            : message.method === "turn/start" ? { turn: { id: routing.turnId } } : {},
      });
      if (message.method === "turn/start")
        setTimeout(() =>
          cli.send({
            method: "turn/completed",
            params: { ...routing, turn: { id: routing.turnId, status: "completed" } },
          }),
        );
    });
    const driverContext = await context();
    // A planning turn offers only the read-only tools; echo_tool stands for a media tool here.
    driverContext.bridge.setActive([]);
    const driver = new CodexDriver(driverContext);
    cleanup.push(() => driver.dispose());
    for (const readOnly of [true, false])
      expect(
        await driver.runTurn(
          { text: "plan, then build", images: [], readOnly },
          recordingSink().sink,
          new AbortController().signal,
        ),
      ).toEqual({ status: "completed" });
    expect(threads).toHaveLength(1);
    expect(threads[0]!.dynamicTools).toEqual([
      expect.objectContaining({ name: "ohmygame_echo_tool" }),
    ]);
  });

  it("counts what a resumed Codex thread spends from the total it resumed with", async () => {
    const usage = (total: number, last: number, turnId = "previous-turn") => ({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        turnId,
        tokenUsage: {
          total: { inputTokens: total, cachedInputTokens: 0, outputTokens: total / 10 },
          last: { inputTokens: last, cachedInputTokens: 0, outputTokens: last / 10 },
        },
      },
    });
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      const params = message.params as Record<string, unknown>;
      const routing = { threadId: "thread-1", turnId: `turn-${String(message.id)}` };
      // Resuming reports the thread's total so far, before any turn runs.
      if (message.method === "thread/resume") cli.send(usage(1000, 300));
      cli.send({
        id: message.id,
        result:
          message.method === "thread/start" ||
          message.method === "thread/resume"
            ? {
                thread: { id: "thread-1" },
                activePermissionProfile: { id: params.permissions },
              }
            : message.method === "turn/start" ? { turn: { id: routing.turnId } } : {},
      });
      if (message.method === "turn/start")
        setTimeout(() => {
          // The first report repeats the resumed total, so nothing is spent yet.
          cli.send(usage(1000, 300, routing.turnId));
          cli.send(usage(1200, 50, routing.turnId));
          // A repeated report, as when a usage limit is hit, spends nothing more.
          cli.send(usage(1200, 50, routing.turnId));
          cli.send({
            method: "turn/completed",
            params: { ...routing, turn: { id: routing.turnId, status: "completed" } },
          });
        });
    });
    const driver = new CodexDriver(await context({ resume: "thread-1" }));
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();

    expect(
      await driver.runTurn(
        { text: "go on", images: [], readOnly: false },
        recorded.sink,
        new AbortController().signal,
      ),
    ).toEqual({ status: "completed" });
    expect(recorded.spent).toEqual(["200:20:0:0"]);
  });

  it("uses Codex's own profiles and approvals for each mode and keeps planning read-only", async () => {
    for (const [permissionMode, approvalPolicy] of [
      [":workspace", "on-request"],
      [":danger-full-access", "never"],
    ] as const) {
      const profile = permissionMode;
      const profiles: unknown[] = [];
      const policies: unknown[] = [];
      const modes: unknown[] = [];
      let config: unknown;
      let activeProfile: string = profile;
      let transitions = 0;
      fakeCli((message, cli) => {
        if (typeof message.method !== "string" || message.id === undefined)
          return;
        const params = message.params as Record<string, unknown>;
        if (message.method === "thread/settings/update") {
          transitions++;
          activeProfile = String(params.permissions);
        }
        if (message.method === "turn/start") activeProfile = String(params.permissions);
        if (message.method === "turn/start") modes.push((params.collaborationMode as { mode: string }).mode);
        const routing = { threadId: "thread-1", turnId: `turn-${String(message.id)}` };
        if (
          ["thread/start", "thread/resume", "turn/start"].includes(
            message.method,
          )
        )
          profiles.push(params.permissions);
        if (message.method === "thread/start") {
          policies.push(params.approvalPolicy);
          config = params.config;
        }
        cli.send({
          id: message.id,
          result:
            message.method === "thread/start" ||
            message.method === "thread/resume"
              ? {
                  thread: { id: "thread-1" },
                  activePermissionProfile: { id: activeProfile },
                }
              : message.method === "turn/start" ? { turn: { id: routing.turnId } } : {},
        });
        if (message.method === "turn/start")
          setTimeout(() =>
            cli.send({
              method: "turn/completed",
              params: { ...routing, turn: { id: routing.turnId, status: "completed" } },
            }),
          );
      });
      const driver = new CodexDriver(await context({ permissionMode }));
      cleanup.push(() => driver.dispose());
      for (const readOnly of [false, true, false])
        expect(
          await driver.runTurn(
            { text: "go", images: [], readOnly },
            recordingSink().sink,
            new AbortController().signal,
          ),
        ).toEqual({ status: "completed" });
      // Start, first turn, resume, then the planning turn's read-only profile.
      expect(profiles).toEqual([profile, profile, profile, ":read-only", profile, profile, profile]);
      expect(transitions).toBe(1);
      expect(modes).toEqual(["default", "plan", "default"]);
      expect(policies).toEqual([approvalPolicy]);
      // The person's Codex configuration stays theirs: no permission profiles or shell policy of OhMyGame's.
      expect(config).toEqual({});
    }
  });

  it("starts a sealed thread with only its dynamic tools, read-only and asking nothing", async () => {
    let started: Record<string, unknown> = {};
    const answers: unknown[] = [];
    fakeCli((message, cli) => {
      if (message.method === undefined && message.id === "ask") {
        answers.push(message.result);
        return;
      }
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      const params = message.params as Record<string, unknown>;
      const routing = { threadId: "thread-1", turnId: `turn-${String(message.id)}` };
      if (message.method === "thread/start") started = params;
      cli.send({
        id: message.id,
        result:
          message.method === "config/read"
            ? { config: { mcp_servers: { personal: { command: "x" } } } }
            : message.method === "thread/start"
              ? { thread: { id: "thread-1" }, activePermissionProfile: { id: params.permissions } }
              : message.method === "turn/start" ? { turn: { id: routing.turnId } } : {},
      });
      if (message.method === "turn/start")
        setTimeout(() => {
          cli.send({
            id: "ask",
            method: "item/commandExecution/requestApproval",
            params: { ...routing, itemId: "c1", command: "ls" },
          });
          setTimeout(() =>
            cli.send({
              method: "turn/completed",
              params: { ...routing, turn: { id: routing.turnId, status: "completed" } },
            }),
          );
        });
    });
    const driver = new CodexDriver(
      await context({ sealed: { ephemeral: true }, permissionMode: ":danger-full-access" }),
    );
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink(() => "allow");
    expect(
      await driver.runTurn({ text: "hi", images: [], readOnly: false }, recorded.sink, new AbortController().signal),
    ).toEqual({ status: "completed" });
    expect(started).toMatchObject({
      permissions: ":read-only",
      approvalPolicy: "never",
      baseInstructions: "Project instructions",
      ephemeral: true,
    });
    expect(started).not.toHaveProperty("developerInstructions");
    expect((started.dynamicTools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["ohmygame_echo_tool"]);
    expect(started.config).toMatchObject({
      "features.shell_tool": false,
      "features.unified_exec": false,
      "features.multi_agent": false,
      "features.multi_agent_v2.enabled": false,
      "features.code_mode_host": false,
      "features.hooks": false,
      "features.view_image": false,
      "features.image_generation": false,
      "agents_md.max_total": 0,
      web_search: "disabled",
      "mcp_servers.personal.enabled": false,
    });
    expect(answers).toEqual([{ decision: "decline" }]);
    expect(recorded.asked).toEqual([]);
  });

  it("does not start a sealed thread when it cannot read which MCP servers to turn off", async () => {
    const methods: string[] = [];
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined) return;
      methods.push(message.method);
      if (message.method === "config/read")
        return cli.send({ id: message.id, error: { code: -32603, message: "config unreadable" } });
      cli.send({ id: message.id, result: {} });
    });
    const driver = new CodexDriver(await context({ sealed: { ephemeral: true } }));
    cleanup.push(() => driver.dispose());
    const outcome = await driver.runTurn({ text: "hi", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal);
    expect(outcome).toMatchObject({ status: "failed", error: expect.stringContaining("config unreadable") });
    expect(methods).not.toContain("thread/start");
  });

  it("leaves out an external OhMyGame connection from the person's own configuration", async () => {
    let config: Record<string, unknown> = {};
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      const params = message.params as Record<string, unknown>;
      const routing = { threadId: "thread-1", turnId: `turn-${String(message.id)}` };
      if (message.method === "thread/start")
        config = params.config as Record<string, unknown>;
      cli.send({
        id: message.id,
        result:
          message.method === "config/read"
            ? {
                config: {
                  mcp_servers: {
                    personal: { command: "x" },
                    "ohmygame-studio": { command: "ohmygame-mcp" },
                  },
                },
              }
            : message.method === "thread/start"
              ? {
                  thread: { id: "thread-1" },
                  activePermissionProfile: { id: params.permissions },
                }
              : message.method === "turn/start" ? { turn: { id: routing.turnId } } : {},
      });
      if (message.method === "turn/start")
        setTimeout(() =>
          cli.send({
            method: "turn/completed",
            params: { ...routing, turn: { id: routing.turnId, status: "completed" } },
          }),
        );
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    await driver.runTurn(
      { text: "hi", images: [], readOnly: false },
      recordingSink().sink,
      new AbortController().signal,
    );
    expect(config["mcp_servers.ohmygame-studio.enabled"]).toBe(false);
    expect(config).not.toHaveProperty("mcp_servers.personal.enabled");
    expect(config).not.toHaveProperty("notify");
  });

  it("shares one app server between conversations and keeps their threads apart", async () => {
    let threads = 0;
    const turns: string[] = [];
    let toolAnswer: unknown;
    let delayStart = false;
    let delayedRpc: unknown;
    const interrupts: Record<string, unknown>[] = [];
    const clis = fakeCli((message, cli) => {
      if (message.id === 900 && "result" in message)
        toolAnswer = message.result;
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      const params = message.params as Record<string, unknown>;
      if (message.method === "thread/start" || message.method === "thread/resume") {
        const id = message.method === "thread/start" ? `thread-${++threads}` : params.threadId;
        return cli.send({
          id: message.id,
          result: {
            thread: { id },
            activePermissionProfile: { id: params.permissions },
          },
        });
      }
      if (message.method === "turn/start") {
        turns.push(String(params.threadId));
        if (delayStart) { delayedRpc = message.id; return; }
        return cli.send({
          id: message.id,
          result: { turn: { id: `turn-${String(params.threadId)}` } },
        });
      }
      if (message.method === "turn/interrupt") interrupts.push(params);
      cli.send({ id: message.id, result: {} });
    });
    const directory = await mkdtemp(
      path.join(tmpdir(), "ohmygame-codex-shared-"),
    );
    const codexServer = { key: `test-${directory}`, directory };
    const first = new CodexDriver(await context({ codexServer }));
    // The second conversation has no tools: a call routed to it would fail.
    const second = new CodexDriver(
      await context({ codexServer, bridge: new ToolBridge([]) }),
    );
    const one = recordingSink();
    const two = recordingSink();
    const firstTurn = first.runTurn(
      { text: "one", images: [], readOnly: false },
      one.sink,
      new AbortController().signal,
    );
    const secondTurn = second.runTurn(
      { text: "two", images: [], readOnly: false },
      two.sink,
      new AbortController().signal,
    );
    // Preparing the shared app server took over two seconds on a Windows runner, past the default wait.
    await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 10_000 });
    expect(clis).toHaveLength(1);
    const cli = clis[0]!;
    // Threads are numbered in the order the conversations asked for them.
    const firstThread = one.sessionId()!;
    const secondThread = two.sessionId()!;
    expect(new Set([firstThread, secondThread]).size).toBe(2);
    // A tool call on the first thread runs with the first conversation's bridge.
    cli.send({
      id: 900,
      method: "item/tool/call",
      params: {
        threadId: firstThread,
        turnId: `turn-${firstThread}`,
        callId: "call-1",
        tool: "echo_tool",
        arguments: { value: "first" },
      },
    });
    await vi.waitFor(() => expect(toolAnswer).toBeDefined());
    expect(toolAnswer).toEqual({
      contentItems: [{ type: "inputText", text: "echo first" }],
      success: true,
    });
    cli.send({
      method: "turn/completed",
      params: {
        threadId: secondThread,
        turn: { id: `turn-${secondThread}`, status: "completed" },
      },
    });
    expect(await secondTurn).toEqual({ status: "completed" });
    let firstSettled = false;
    void firstTurn.then(() => (firstSettled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(firstSettled).toBe(false);
    cli.send({
      method: "turn/completed",
      params: {
        threadId: firstThread,
        turn: { id: `turn-${firstThread}`, status: "completed" },
      },
    });
    expect(await firstTurn).toEqual({ status: "completed" });
    // A shared server may acknowledge a turn after its conversation was closed.
    delayStart = true;
    const controller = new AbortController();
    const lateTurn = first.runTurn({ text: "stop before acknowledgement", images: [], readOnly: false }, one.sink, controller.signal);
    await vi.waitFor(() => expect(delayedRpc).toBeDefined());
    controller.abort();
    await first.dispose();
    expect(await lateTurn).toEqual({ status: "aborted" });
    expect(cli.exited).toBeFalsy();
    cli.send({ id: delayedRpc, result: { turn: { id: "late-turn" } } });
    await vi.waitFor(() => expect(interrupts).toContainEqual({ threadId: firstThread, turnId: "late-turn" }));
    await second.dispose();
    expect(cli.exited).toBe(true);
    await expect(stat(directory)).rejects.toThrow();
  });

  it("keeps a shared app server a while after its last conversation, for the next sealed turn", async () => {
    let threads = 0;
    const unsubscribed: unknown[] = [];
    const clis = fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined) return;
      const params = message.params as Record<string, unknown>;
      if (message.method === "thread/unsubscribe") unsubscribed.push(params.threadId);
      if (message.method === "thread/start")
        return cli.send({ id: message.id, result: { thread: { id: `thread-${++threads}` }, activePermissionProfile: { id: params.permissions } } });
      if (message.method === "turn/start") {
        cli.send({ id: message.id, result: { turn: { id: "turn-1" } } });
        setTimeout(() => cli.send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: "turn-1", status: "completed" } } }), 0);
        return;
      }
      cli.send({ id: message.id, result: {} });
    });
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-codex-idle-"));
    const codexServer = { key: `idle-${directory}`, directory, idleMs: 1_500 };
    const turn = async () => {
      const driver = new CodexDriver(await context({ codexServer, bridge: new ToolBridge([]) }));
      const recorded = recordingSink();
      expect(await driver.runTurn({ text: "hi", images: [], readOnly: false }, recorded.sink, new AbortController().signal)).toEqual({ status: "completed" });
      await driver.dispose();
      return recorded.sessionId();
    };
    const first = await turn();
    // With nobody using it, the server waits, without the thread it no longer needs.
    expect(clis[0]!.exited).toBeFalsy();
    await vi.waitFor(() => expect(unsubscribed).toEqual([first]));
    // The next turn starts on it, and after a while unused it stops and its folder goes.
    const second = await turn();
    expect(clis).toHaveLength(1);
    await vi.waitFor(() => expect(unsubscribed).toEqual([first, second]));
    await vi.waitFor(() => expect(clis[0]!.exited).toBe(true), { timeout: 6_000 });
    // The folder goes only after the process has stopped, and the idle timer awaits nobody; the next conversation waits for it.
    await vi.waitFor(() => expect(stat(directory)).rejects.toThrow(), { timeout: 5_000 });
  });

  it("projects quota windows from initial limits and live updates", async () => {
    const routing = { threadId: "thread-1", turnId: "turn-1" };
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      const result =
        message.method === "thread/start"
          ? {
              thread: { id: "thread-1" },
              activePermissionProfile: {
                id: (message.params as Record<string, unknown>).permissions,
              },
            }
          : message.method === "account/rateLimits/read"
            ? {
                rateLimitsByLimitId: {
                  codex: {
                    primary: {
                      usedPercent: 25,
                      windowDurationMins: 300,
                      resetsAt: 1234,
                    },
                  },
                },
              }
            : message.method === "turn/start" ? { turn: { id: routing.turnId } } : {};
      cli.send({ id: message.id, result });
      if (message.method === "turn/start")
        setTimeout(() => {
          cli.send({
            method: "account/rateLimits/updated",
            params: {
              rateLimits: {
                secondary: { usedPercent: 120, windowDurationMins: 10080 },
              },
            },
          });
          cli.send({
            method: "turn/completed",
            params: { ...routing, turn: { id: routing.turnId, status: "completed" } },
          });
        }, 0);
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    await driver.runTurn(
      { text: "quota", images: [], readOnly: false },
      recorded.sink,
      new AbortController().signal,
    );
    expect(recorded.calls).toContain(
      'limits:[{"id":"codex/primary","usedPercent":25,"windowMinutes":300,"resetsAt":1234}]',
    );
    expect(recorded.calls).toContain(
      'limits:[{"id":"codex/secondary","usedPercent":100,"windowMinutes":10080}]',
    );
  });

  it.each(["thread/resume", "turn/start"])("reports expired %s without silently creating an empty thread", async (expiredMethod) => {
    const methods: string[] = [];
    fakeCli((message, cli) => {
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      methods.push(message.method);
      const params = message.params as Record<string, unknown>;
      cli.send(
        message.method === expiredMethod
          ? { id: message.id, error: { message: "thread not found" } }
          : { id: message.id, result: message.method === "thread/resume"
            ? { thread: { id: "expired" }, activePermissionProfile: { id: params.permissions } }
            : {} },
      );
    });
    const driver = new CodexDriver(await context({ resume: "expired" }));
    cleanup.push(() => driver.dispose());
    await expect(
      driver.runTurn(
        { text: "continue", images: [], readOnly: false },
        recordingSink().sink,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(NativeSessionExpiredError);
    expect(methods).not.toContain("thread/start");
  });

  it("shows what Codex asks for and grants exactly that, for the turn or its session", async () => {
    const answers: Array<Record<string, unknown>> = [];
    const reference = {
      fileSystem: {
        read: ["/tmp/reference"],
        write: null,
        entries: [
          { path: { type: "path", path: "/tmp/reference" }, access: "read" },
        ],
      },
      network: { enabled: true },
    };
    fakeCli((message, cli) => {
      if (typeof message.id === "string" && message.id.startsWith("grant-")) {
        answers.push(message.result as Record<string, unknown>);
        if (message.id === "grant-secrets")
          cli.send({
            id: "grant-reference",
            method: "item/permissions/requestApproval",
            params: { threadId: "thread-1", turnId: "turn-1", permissions: reference, reason: "Read reference files" },
          });
        else
          cli.send({
            method: "turn/completed",
            params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
          });
        return;
      }
      if (!message.method || message.id === undefined) return;
      cli.send({
        id: message.id,
        result:
          message.method === "thread/start"
            ? {
                thread: { id: "thread-1" },
                activePermissionProfile: {
                  id: (message.params as Record<string, unknown>).permissions,
                },
              }
            : message.method === "turn/start"
              ? { turn: { id: "turn-1" } }
              : {},
      });
      if (message.method === "turn/start")
        setTimeout(
          () =>
            cli.send({
              id: "grant-secrets",
              method: "item/permissions/requestApproval",
              params: {
                threadId: "thread-1", turnId: "turn-1",
                permissions: {
                  fileSystem: { read: ["/tmp/secrets/auth.json"], write: null },
                },
              },
            }),
          0,
        );
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink((details) =>
      details.paths?.some((entry) => entry.path.startsWith("/tmp/secrets"))
        ? "deny"
        : "allow-always",
    );
    await driver.runTurn(
      { text: "permissions", images: [], readOnly: false },
      recorded.sink,
      new AbortController().signal,
    );
    expect(recorded.asked).toEqual([
      expect.objectContaining({
        paths: [{ path: "/tmp/secrets/auth.json", access: "read" }],
      }),
      expect.objectContaining({
        paths: [{ path: "/tmp/reference", access: "read" }],
        network: true,
        reason: "Read reference files",
        always: { scope: "session", rules: [] },
      }),
    ]);
    expect(answers).toEqual([
      { permissions: {}, scope: "turn" },
      { permissions: reference, scope: "session" },
    ]);
  });

  it("rejects write permission grants during a planning turn", async () => {
    let answer: unknown;
    fakeCli((message, cli) => {
      if (message.id === "plan-write") {
        answer = message.result;
        cli.send({
          method: "turn/completed",
          params: { threadId: "plan-thread", turn: { id: "turn-1", status: "completed" } },
        });
        return;
      }
      if (typeof message.method !== "string" || message.id === undefined)
        return;
      const params = message.params as Record<string, unknown>;
      cli.send({
        id: message.id,
        result:
          message.method === "thread/start"
            ? {
                thread: { id: "plan-thread" },
                activePermissionProfile: { id: params.permissions },
              }
            : message.method === "turn/start" ? { turn: { id: "turn-1" } } : {},
      });
      if (message.method === "turn/start") {
        expect(params.permissions).toBe(":read-only");
        setTimeout(
          () =>
            cli.send({
              id: "plan-write",
              method: "item/permissions/requestApproval",
              params: {
                threadId: "plan-thread", turnId: "turn-1",
                permissions: { fileSystem: { write: ["/tmp/workspace/a"] } },
              },
            }),
          0,
        );
      }
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink(() => "allow");
    await driver.runTurn(
      { text: "plan", images: [], readOnly: true },
      recorded.sink,
      new AbortController().signal,
    );
    expect(answer).toEqual({ permissions: {}, scope: "turn" });
    expect(recorded.asked).toEqual([]);
  });

  it.each([
    { toolName: "echo_tool", enabled: true },
    { toolName: "mcp", enabled: true },
    { toolName: "mcp", enabled: false },
  ])("runs $toolName (enabled: $enabled) with Codex's own approvals", async ({ toolName, enabled }) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const toolResult = {
      contentItems: [
        {
          type: "inputText",
          text: enabled ? "echo y" : `Tool ${toolName} is not available`,
        },
      ],
      success: enabled,
    };
    const requests: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const pending = new Map<
      number,
      (result: Record<string, unknown>) => void
    >();
    let serverId = 100;
    const fromServer = (
      cli: FakeCli,
      method: string,
      params: Record<string, unknown>,
    ) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = ++serverId;
        pending.set(id, resolve);
        cli.send({ jsonrpc: "2.0", id, method, params });
      });
    const notify = (
      cli: FakeCli,
      method: string,
      params: Record<string, unknown>,
    ) => cli.send({ jsonrpc: "2.0", method, params });
    fakeCli(async (message, cli) => {
      if (message.method === undefined && typeof message.id === "number") {
        pending.get(message.id)?.(message.result as Record<string, unknown>);
        return;
      }
      const method = String(message.method);
      requests.push({
        method,
        params: (message.params ?? {}) as Record<string, unknown>,
      });
      const reply = (result: unknown) =>
        cli.send({ jsonrpc: "2.0", id: message.id, result });
      if (method === "initialized") return;
      if (method === "initialize") return reply({});
      if (method === "config/read")
        return reply({
          config: { mcp_servers: { personal: { command: "x" } } },
        });
      if (method === "thread/start")
        return reply({
          thread: { id: "thread-1" },
          activePermissionProfile: {
            id: (message.params as Record<string, unknown>).permissions,
          },
        });
      if (method !== "turn/start") return reply({});
      reply({ turn: { id: "turn-1" } });
      const turn = { threadId: "thread-1", turnId: "turn-1" };
      notify(cli, "item/started", {
        ...turn,
        item: { type: "agentMessage", id: "msg-1", text: "" },
      });
      notify(cli, "item/agentMessage/delta", {
        ...turn,
        itemId: "msg-1",
        delta: "Working",
      });
      notify(cli, "item/completed", {
        ...turn,
        item: { type: "agentMessage", id: "msg-1", text: "Working" },
      });
      // The plan Codex proposes in its plan mode is shown as the turn's plan.
      notify(cli, "item/completed", {
        ...turn,
        item: { type: "plan", id: "plan-1", text: "# Plan" },
      });
      notify(cli, "item/started", {
        ...turn,
        item: {
          type: "dynamicToolCall",
          id: "call-1",
          tool: `ohmygame_${toolName}`,
          arguments: { value: "y" },
        },
      });
      expect(
        await fromServer(cli, "item/tool/call", {
          ...turn,
          callId: "call-1",
          tool: `ohmygame_${toolName}`,
          arguments: { value: "y" },
        }),
      ).toEqual(toolResult);
      notify(cli, "item/completed", {
        ...turn,
        item: {
          type: "dynamicToolCall",
          id: "call-1",
          tool: `ohmygame_${toolName}`,
          ...toolResult,
        },
      });
      notify(cli, "item/started", {
        ...turn,
        item: {
          type: "commandExecution",
          id: "cmd-1",
          command: "/bin/zsh -lc 'touch /tmp/workspace/a'",
        },
      });
      // Codex asks when its sandbox would stop the command; the person decides.
      expect(
        await fromServer(cli, "item/commandExecution/requestApproval", {
          ...turn,
          itemId: "cmd-1",
          command: "/bin/zsh -lc 'touch /tmp/workspace/a'",
          startedAtMs: 1,
        }),
      ).toEqual({ decision: "decline" });
      notify(cli, "item/completed", {
        ...turn,
        item: {
          type: "commandExecution",
          id: "cmd-1",
          command: "touch",
          status: "declined",
          aggregatedOutput: "",
        },
      });
      notify(cli, "thread/tokenUsage/updated", {
        ...turn,
        tokenUsage: {
          total: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 5 },
          last: { inputTokens: 30, cachedInputTokens: 20, outputTokens: 5 },
          modelContextWindow: 400_000,
        },
      });
      clock.mockReturnValue(2000);
      notify(cli, "turn/completed", {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      });
    });
    // Fast mode rides along with one of the two runs.
    const driverContext = await context({ model: "gpt-5.6-sol", ...(enabled ? { fastMode: true } : {}) }, toolName);
    driverContext.bridge.setActive(enabled ? [toolName] : []);
    const driver = new CodexDriver(driverContext);
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    const usage = vi.spyOn(recorded.sink, "usage");
    const outcome = await driver.runTurn(
      {
        text: "go",
        images: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
        readOnly: false,
      },
      recorded.sink,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: "completed" });
    const thread = requests.find(
      (request) => request.method === "thread/start",
    )!.params;
    expect(thread).toMatchObject({
      cwd: "/tmp/workspace",
      approvalPolicy: "on-request",
      permissions: ":workspace",
      developerInstructions: "Project instructions",
      // The person's own Codex configuration applies unchanged.
      config: {},
    });
    expect(thread.dynamicTools).toEqual([
      expect.objectContaining({ type: "function", name: `ohmygame_${toolName}` }),
    ]);
    const turn = requests.find(
      (request) => request.method === "turn/start",
    )!.params;
    // Fast mode sets the tier for the turn only; off leaves Codex's own setting.
    expect(turn.serviceTierForTurn).toBe(enabled ? "priority" : undefined);
    expect(turn).toMatchObject({
      threadId: "thread-1",
      effort: "high",
      input: [
        { type: "text", text: "go" },
        { type: "image", url: "data:image/png;base64,AAAA" },
      ],
    });
    // The first report of a thread counts its latest request.
    expect(recorded.spent).toEqual(["10:5:20:0"]);
    expect(recorded.sessionId()).toBe("thread-1");
    expect(recorded.calls).toEqual([
      "text:msg-1:Working",
      "textDone:msg-1:Working",
      "proposedPlan:plan-1:# Plan",
      `toolCall:call-1:${toolName}:{"value":"y"}`,
      "toolStarted:call-1",
      `toolResult:call-1:${!enabled}`,
      'toolCall:cmd-1:bash:{"command":"touch /tmp/workspace/a"}',
      "toolStarted:cmd-1",
      "toolResult:cmd-1:true",
      "usage:10:5:400000:35",
      "usage:10:5:400000:35",
    ]);
    expect(usage).toHaveBeenCalledTimes(2);
    expect(usage.mock.calls[0]?.[3]).toBeUndefined();
    expect(usage.mock.calls[1]).toEqual([
      { input: 10, output: 5, cacheRead: 20, cacheWrite: 0 },
      400_000,
      35,
      { tokensPerSecond: 5, cacheHitPercent: 67 },
    ]);
    expect(recorded.results.get("call-1")?.result.details).toEqual(
      enabled ? {
        artifact: { type: "image", path: "art.png", mediaType: "image/png" },
      } : undefined,
    );
    expect(recorded.asked).toEqual([
      {
        kind: "command",
        tool: "shell",
        command: "touch /tmp/workspace/a",
        always: { scope: "session", rules: [] },
      },
    ]);
    expect(turn).not.toHaveProperty("sandboxPolicy");
    expect(turn.permissions).toBe(":workspace");
  });
});

describe("OpenCode adapter", () => {
  it("cancels startup before OpenCode announces its listening address", async () => {
    let spawned!: () => void;
    const ready = new Promise<void>((resolve) => {
      spawned = resolve;
    });
    const clis = fakeCli((message) => {
      if (message.type === "spawned") spawned();
    });
    const ctx = await context();
    const session = new NativeCodingSession({
      runtime: "opencode-cli",
      model: "test/model",
      sessionManager: SessionManager.inMemory(ctx.workspacePath),
      toolNames: [],
      cancellationTimeoutMs: 10,
      createDriver: () => new OpenCodeDriver(ctx),
      requestUserInput: async () => { throw new Error("Unexpected user input request"); }, requestApproval: async () => "deny",
    });
    cleanup.push(() => session.dispose());
    const run = session.prompt("cancel startup");
    await ready;
    await session.abort();
    await run;
    expect(clis[0]!.exited).toBe(true);
  });

  async function openCodeFixture(overrides: Partial<DriverContext> = {}) {
    const ctx = await context({
      model: "anthropic/claude-sonnet-5",
      reasoningLevel: "high",
      permissionMode: "default",
      ...overrides,
    });
    const sent: Array<{ method: string; route: string; body: unknown }> = [];
    let events: ServerResponse | undefined;
    // A session made before keeps OhMyGame's former ask-everything rule until a turn replaces it.
    let sessionPermissions: unknown = [
      { action: "*", resource: "*", effect: "ask" },
    ];
    let sessionMissing = false;
    let sessionMoved = false;
    let pendingConfiguration = 0;
    const emit = (type: string, data: Record<string, unknown> = {}) =>
      events?.write(
        `data: ${JSON.stringify({ type, data: { sessionID: "ses_1", ...data } })}\n\n`,
      );
    let prompt: () => void = () => {};
    let modelChanged: () => void = () => {};
    let sessionChecked: () => void = () => {};
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://localhost");
      const route = url.pathname;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : undefined;
      sent.push({ method: request.method!, route, body });
      expect(request.headers.authorization).toMatch(/^Basic /);
      if (route === "/api/event") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        events = response;
        emit("server.connected", {});
        return;
      }
      response.setHeader("content-type", "application/json");
      const reply = (value: unknown) => response.end(JSON.stringify(value));
      if (route === "/api/info") return reply({ version: "2.1.0" });
      if (route === "/api/mcp")
        return reply({
          data: [
            { name: "ohmygame", status: { status: "connected" } },
            { name: "chrome devtools", status: { status: "connected" } },
          ],
        });
      if (route === "/api/location") {
        expect(url.searchParams.get("location[directory]")).toBe(
          ctx.workspacePath,
        );
        return reply({
          directory: ctx.workspacePath,
          project: { id: "project", directory: ctx.workspacePath },
        });
      }
      if (route === "/api/agent" && pendingConfiguration-- > 0)
        return reply({ data: [{ id: "build" }] });
      if (route === "/api/agent")
        return reply({
          data: ["build", "plan", ...(ctx.sealed ? ["ohmygame-sealed"] : [])].map((id) => ({ id })),
        });
      if (route === "/api/session" && request.method === "POST")
        return reply({ data: { id: "ses_1" } });
      if (route === "/api/session/ses_1") {
        if (sessionMissing) return response.writeHead(404).end("{}");
        if (request.method === "PATCH") {
          sessionPermissions = body.permissions;
          return response.writeHead(204).end();
        }
        sessionChecked();
        return reply({
          data: {
            id: "ses_1",
            location: {
              directory: sessionMoved
                ? "/another-workspace"
                : ctx.workspacePath,
            },
            permissions: sessionPermissions,
          },
        });
      }
      if (route.endsWith("/prompt")) {
        response.end("{}");
        emit("session.execution.started");
        prompt();
        return;
      }
      if (route.endsWith("/interrupt")) {
        response.end("{}");
        emit("session.execution.interrupted");
        return;
      }
      if (route.endsWith("/compact")) {
        response.end("{}");
        emit("session.compaction.started", { reason: "manual" });
        emit("session.compaction.ended", { reason: "manual", text: "summary" });
        emit("session.execution.succeeded");
        return;
      }
      if (route.includes("/permission/")) {
        response.writeHead(204).end();
        return;
      }
      if (route.endsWith("/model")) modelChanged();
      if (route.endsWith("/agent") || route.endsWith("/model"))
        return response.writeHead(204).end();
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          events?.end();
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const port = (server.address() as { port: number }).port;
    const clis = fakeCli((message, cli) => {
      if (message.type === "spawned")
        queueMicrotask(() => cli.send({ url: `http://127.0.0.1:${port}` }));
    });
    const driver = new OpenCodeDriver(ctx);
    cleanup.push(() => driver.dispose());
    return {
      driver,
      ctx,
      clis,
      sent,
      emit,
      onPrompt: (callback: () => void) => {
        prompt = callback;
      },
      sessionPermissions: () => sessionPermissions,
      missing: () => {
        sessionMissing = true;
      },
      move: () => {
        sessionMoved = true;
      },
      deferConfiguration: () => {
        pendingConfiguration = 2;
      },
      onModelChange: (callback: () => void) => {
        modelChanged = callback;
      },
      onSessionCheck: (callback: () => void) => {
        sessionChecked = callback;
      },
    };
  }

  it("does not cache the early model list before OpenCode registers its providers", async () => {
    const ctx = await context();
    let catalogReady = false;
    let modelReads = 0;
    const server = createServer((request, response) => {
      const route = new URL(request.url!, "http://localhost").pathname;
      response.setHeader("content-type", "application/json");
      const reply = (value: unknown) =>
        response.end(JSON.stringify({ data: value }));
      if (route === "/api/event") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("data: {}\n\n");
        return;
      }
      if (route === "/api/info")
        return response.end(JSON.stringify({ version: "2.4.1" }));
      if (route === "/api/location")
        return response.end(
          JSON.stringify({
            directory: ctx.privateDirectory,
            project: { id: "project" },
          }),
        );
      if (route === "/api/agent")
        return reply(["build", "plan"].map((id) => ({ id })));
      if (route === "/api/provider")
        return reply(
          catalogReady
            ? [{ id: "opencode" }, { id: "opencode-go" }]
            : [{ id: "opencode" }],
        );
      if (route === "/api/model") {
        modelReads++;
        // Before the provider registers, its models are merged into opencode.
        if (modelReads >= 3) catalogReady = true;
        return reply([
          {
            id: "deepseek-v4.1-flash",
            providerID: "opencode",
            enabled: true,
            capabilities: { tools: true },
          },
          {
            id: "kimi-k3",
            providerID: catalogReady ? "opencode-go" : "opencode",
            enabled: true,
            capabilities: { tools: true },
          },
        ]);
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const port = (server.address() as { port: number }).port;
    fakeCli((message, cli) => {
      if (message.type === "spawned")
        queueMicrotask(() => cli.send({ url: `http://127.0.0.1:${port}` }));
    });
    const output = await OpenCodeDriver.discover({
      binaryPath: "/usr/local/bin/fake",
      env: {},
      privateDirectory: ctx.privateDirectory,
    });
    expect(modelReads).toBeGreaterThanOrEqual(3);
    expect(discovery.parseOpenCodeModels(output)).toEqual([
      expect.objectContaining({ id: "opencode/deepseek-v4.1-flash" }),
      expect.objectContaining({ id: "opencode-go/kimi-k3" }),
    ]);
  });

  it("waits for v2 configuration transforms before offering a turn", async () => {
    const f = await openCodeFixture();
    f.deferConfiguration();
    f.onPrompt(() => f.emit("session.execution.succeeded"));
    expect(
      await f.driver.runTurn(
        { text: "go", images: [], readOnly: false },
        recordingSink().sink,
        new AbortController().signal,
      ),
    ).toEqual({ status: "completed" });
    expect(f.sent.filter((r) => r.route === "/api/agent")).toHaveLength(3);
    expect(f.sent.findIndex((r) => r.route === "/api/session")).toBeGreaterThan(
      f.sent.findLastIndex((r) => r.route === "/api/agent"),
    );
  });

  it.each([false, true])("forwards OpenCode retry attempts without a fabricated maximum (failed: %s)", async (failed) => {
    const f = await openCodeFixture();
    f.onPrompt(() => {
      const error = { message: "Server unavailable" };
      f.emit("session.retry.scheduled", { attempt: 2, at: Date.now() + 1200, error });
      if (failed) {
        f.emit("session.step.failed", { error });
        f.emit("session.execution.failed", { error });
      } else {
        f.emit("session.text.delta", { assistantMessageID: "assistant", ordinal: 0, delta: "ok" });
        f.emit("session.execution.succeeded");
      }
    });
    const { sink } = recordingSink();
    sink.retryStart = vi.fn();
    sink.retryRecovered = vi.fn();
    expect(await f.driver.runTurn({ text: "retry", images: [], readOnly: false }, sink, new AbortController().signal))
      .toEqual(failed ? { status: "failed", error: "Server unavailable" } : { status: "completed" });
    expect(sink.retryStart).toHaveBeenCalledExactlyOnceWith({ attempt: 2, delayMs: expect.any(Number), errorMessage: "Server unavailable" });
    expect(sink.retryRecovered).toHaveBeenCalledTimes(failed ? 0 : 1);
  });

  it("does not send a late prompt when cancellation arrives while selecting the model", async () => {
    const f = await openCodeFixture();
    const controller = new AbortController();
    f.onModelChange(() => controller.abort());
    expect(
      await f.driver.runTurn(
        { text: "cancel", images: [], readOnly: false },
        recordingSink().sink,
        controller.signal,
      ),
    ).toEqual({ status: "aborted" });
    expect(f.sent.some((r) => r.route.endsWith("/prompt"))).toBe(false);
  });

  it("does not start compaction after cancellation, including during session setup", async () => {
    for (const phase of ["before-start", "session-setup"]) {
      const f = await openCodeFixture();
      const recorded = recordingSink();
      const controller = new AbortController();
      if (phase === "before-start") controller.abort();
      else f.onSessionCheck(() => controller.abort());
      await f.driver.compact(recorded.sink, controller.signal);
      expect(f.sent.some((r) => r.route.endsWith("/compact"))).toBe(false);
      expect(recorded.calls.filter((c) => c.startsWith("compaction:"))).toEqual([]);
      if (phase === "before-start") expect(f.clis).toEqual([]);
    }
  });

  it("drives v2 messages, images, named Skills, thinking, tools, usage and planning permissions", async () => {
    const f = await openCodeFixture();
    const recorded = recordingSink();
    f.onPrompt(() => {
      f.emit("session.reasoning.started", {
        assistantMessageID: "msg_a",
        ordinal: 0,
      });
      f.emit("session.reasoning.delta", {
        assistantMessageID: "msg_a",
        ordinal: 0,
        delta: "Thinking",
      });
      f.emit("session.reasoning.ended", {
        assistantMessageID: "msg_a",
        ordinal: 0,
        text: "Thinking",
      });
      f.emit("session.tool.input.started", {
        assistantMessageID: "msg_a",
        id: "call_1",
        name: "shell",
      });
      f.emit("session.tool.input.delta", {
        assistantMessageID: "msg_a",
        id: "call_1",
        delta: '{"command":',
      });
      f.emit("session.tool.called", {
        assistantMessageID: "msg_a",
        id: "call_1",
        input: { command: "sudo ls" },
        executed: true,
      });
      f.emit("permission.asked", {
        id: "per_1",
        action: "shell",
        resources: ["sudo ls"],
        metadata: { command: "sudo ls" },
        source: { type: "tool", id: "call_1", messageID: "msg_a" },
      });
      f.emit("permission.asked", {
        id: "per_2",
        action: "subagent",
        resources: ["explore"],
        metadata: {},
        save: ["*"],
      });
    });
    const run = f.driver.runTurn(
      {
        text: "go",
        images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
        readOnly: true,
        skills: ["review", "map-design"],
        projectSkills: [{ name: "start", displayName: "Start here", description: "", file: "/game/.opencode/skills/start/SKILL.md", userOnly: false }],
      },
      recorded.sink,
      new AbortController().signal,
    );
    await expect
      .poll(
        () =>
          f.sent.filter(
            (r) => r.route.includes("/permission/") && r.method === "POST",
          ).length,
      )
      .toBe(2);
    f.emit("session.tool.failed", {
      id: "call_1",
      error: { type: "declined", message: "rejected" },
      executed: true,
    });
    f.emit("session.text.ended", {
      assistantMessageID: "msg_a",
      ordinal: 1,
      text: "Could not",
    });
    f.emit("session.step.ended", {
      assistantMessageID: "msg_a",
      tokens: { input: 30, output: 4, reasoning: 6, cache: { read: 10, write: 0 } },
    });
    f.emit("session.execution.succeeded");
    expect(await run).toEqual({ status: "completed" });
    expect(f.sent).toContainEqual({
      method: "POST",
      route: "/api/session/ses_1/model",
      body: {
        model: {
          providerID: "anthropic",
          id: "claude-sonnet-5",
          variant: "high",
        },
      },
    });
    expect(f.sent).toContainEqual({
      method: "POST",
      route: "/api/session/ses_1/agent",
      body: { agent: "plan" },
    });
    expect(f.sent).toContainEqual({
      method: "POST",
      route: "/api/session/ses_1/prompt",
      body: {
        text: "Load and follow these Skills before you answer: review, map-design, start.\n\ngo",
        files: [{ name: "image-1", uri: "data:image/png;base64,aGVsbG8=" }],
      },
    });
    expect(f.sent).toContainEqual({
      method: "POST",
      route: "/api/session/ses_1/permission/per_1/reply",
      body: {
        decision: "reject",
        message: expect.stringContaining("planning turn"),
      },
    });
    // Planning never stops to ask; OpenCode's plan agent decides what runs without asking.
    expect(f.sent).toContainEqual({
      method: "POST",
      route: "/api/session/ses_1/permission/per_2/reply",
      body: {
        decision: "reject",
        message: expect.stringContaining("planning turn"),
      },
    });
    expect(recorded.asked).toEqual([]);
    // Reasoning is reported apart from output but counts as output spent.
    expect(recorded.spent).toEqual(["30:10:10:0"]);
    expect(recorded.sessionId()).toBe("opencode-v2:ses_1");
    expect(recorded.calls).toEqual([
      "thinking:msg_a:reasoning:0:Thinking",
      "thinkingDone:msg_a:reasoning:0",
      'toolCall:call_1:bash:{"command":"sudo ls"}',
      "toolStarted:call_1",
      "toolResult:call_1:true",
      "text:msg_a:text:1:Could not",
      "textDone:msg_a:text:1:Could not",
      "usage:30:4::40",
    ]);
    expect(f.clis[0]!.args).toEqual([
      "serve",
      "--stdio",
      "--hostname",
      "127.0.0.1",
      "--port",
      "0",
    ]);
    const config = JSON.parse(f.clis[0]!.env.OPENCODE_CONFIG_CONTENT!);
    expect(config).toMatchObject({ snapshots: false, share: "disabled" });
    // The person's own OpenCode permission rules stay in charge.
    expect(config).not.toHaveProperty("permissions");
    expect(config).not.toHaveProperty("agents");
    expect(await readFile(config.instructions[0], "utf8")).toBe(
      "Project instructions",
    );
    expect(f.clis[0]!.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
  });

  it("resumes a v2 session, replaces OhMyGame's former rules, compacts it and reports terminal failures", async () => {
    const f = await openCodeFixture({ resume: "opencode-v2:ses_1" });
    const recorded = recordingSink();
    f.onPrompt(() =>
      f.emit("session.execution.failed", {
        error: { type: "provider", message: "No model access" },
      }),
    );
    expect(
      await f.driver.runTurn(
        { text: "go", images: [], readOnly: false },
        recorded.sink,
        new AbortController().signal,
      ),
    ).toEqual({ status: "failed", error: "No model access" });
    expect(
      f.sent.some((r) => r.route === "/api/session" && r.method === "POST"),
    ).toBe(false);
    // Only this session's staged Skills are added to OpenCode's own rules.
    const skills = stagedSkillsRoot("opencode-cli", f.ctx.privateDirectory);
    expect(f.sessionPermissions()).toEqual([
      { action: "external_directory", resource: skills, effect: "allow" },
      { action: "external_directory", resource: `${skills}/*`, effect: "allow" },
    ]);
    await f.driver.compact(recorded.sink, new AbortController().signal);
    expect(recorded.calls.filter((c) => c.startsWith("compaction:"))).toEqual([
      "compaction:start",
      "compaction:end",
    ]);
  });

  it("allows everything in its Allow all mode, except while planning", async () => {
    const f = await openCodeFixture({ permissionMode: "allow" });
    f.onPrompt(() => f.emit("session.execution.succeeded"));
    const allowAll = { action: "*", resource: "*", effect: "allow" };
    for (const [readOnly, allowed] of [
      [false, true],
      [true, false],
      [false, true],
    ] as const) {
      expect(
        await f.driver.runTurn(
          { text: "go", images: [], readOnly },
          recordingSink().sink,
          new AbortController().signal,
        ),
      ).toEqual({ status: "completed" });
      expect(f.sessionPermissions()).toEqual(
        allowed ? expect.arrayContaining([allowAll]) : expect.not.arrayContaining([allowAll]),
      );
    }
    // A turn changes the session's rules only when its mode needs different ones.
    expect(f.sent.filter((r) => r.method === "PATCH")).toHaveLength(3);
  });

  it("runs a sealed turn as an agent of its own with only OhMyGame's tools", async () => {
    const f = await openCodeFixture({ sealed: { ephemeral: true }, permissionMode: "allow" });
    const recorded = recordingSink(() => "allow");
    f.onPrompt(() => {
      f.emit("permission.asked", { id: "per_1", action: "bash", resources: ["ls"], save: ["ls"] });
      setTimeout(() => f.emit("session.execution.succeeded"), 20);
    });
    expect(
      await f.driver.runTurn({ text: "go", images: [], readOnly: false }, recorded.sink, new AbortController().signal),
    ).toEqual({ status: "completed" });
    const env = f.clis[0]!.env;
    expect(env).toMatchObject({ OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
    const agent = config.agent["ohmygame-sealed"];
    expect(agent).toMatchObject({ mode: "primary", prompt: "Project instructions" });
    // Its own tools are denied by name: a "*" rule would drop OhMyGame's MCP tools too.
    expect(agent.permission).toMatchObject({ bash: "deny", shell: "deny", read: "deny", edit: "deny", webfetch: "deny", task: "deny" });
    expect(Object.keys(agent.permission)).not.toContain("*");
    expect(Object.keys(agent.permission).some((name) => name.startsWith("ohmygame"))).toBe(false);
    expect(config).not.toHaveProperty("instructions");
    expect(f.sent.find((r) => r.route.endsWith("/agent") && r.method === "POST")?.body).toEqual({ agent: "ohmygame-sealed" });
    // Nothing is asked and nothing allowed beyond the bridge.
    expect(recorded.asked).toEqual([]);
    // An ephemeral turn leaves no session behind.
    await f.driver.dispose();
    expect(f.sent.filter((r) => r.method === "DELETE").map((r) => r.route)).toEqual(["/api/session/ses_1"]);
    // A session it continues, rather than made, is not its to delete.
    const resumed = await openCodeFixture({ sealed: { ephemeral: true }, resume: "opencode-v2:ses_1" });
    resumed.onPrompt(() => resumed.emit("session.execution.succeeded"));
    await resumed.driver.runTurn({ text: "go", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal);
    await resumed.driver.dispose();
    expect(resumed.sent.filter((r) => r.method === "DELETE")).toEqual([]);
    // The person's other MCP servers are denied for the session; OhMyGame's stays.
    expect(f.sessionPermissions()).toEqual([
      { action: "chrome devtools_*", resource: "*", effect: "deny" },
      { action: "chrome_devtools_*", resource: "*", effect: "deny" },
    ]);
  });

  it("asks the person what OpenCode asks and saves its patterns when always allowed", async () => {
    const f = await openCodeFixture();
    const recorded = recordingSink(() => "allow-always");
    f.onPrompt(() =>
      f.emit("permission.asked", {
        id: "per_1",
        action: "shell",
        resources: ["npm install three"],
        metadata: { command: "npm install three" },
        save: ["npm install *"],
      }),
    );
    const run = f.driver.runTurn(
      { text: "go", images: [], readOnly: false },
      recorded.sink,
      new AbortController().signal,
    );
    await expect
      .poll(() => f.sent.some((r) => r.route.endsWith("/per_1/reply")))
      .toBe(true);
    f.emit("session.execution.succeeded");
    expect(await run).toEqual({ status: "completed" });
    expect(recorded.asked).toEqual([
      {
        kind: "command",
        tool: "shell",
        command: "npm install three",
        always: { scope: "saved", rules: ["npm install *"] },
      },
    ]);
    expect(f.sent).toContainEqual({
      method: "POST",
      route: "/api/session/ses_1/permission/per_1/reply",
      body: { decision: "always" },
    });
  });

  it("rebuilds a native session moved out of the app workspace", async () => {
    const f = await openCodeFixture({ resume: "opencode-v2:ses_1" });
    f.move();
    await expect(
      f.driver.runTurn(
        { text: "resume", images: [], readOnly: false },
        recordingSink().sink,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(NativeSessionExpiredError);
    expect(f.sent.some((r) => r.route.endsWith("/prompt"))).toBe(false);
  });

  it.each(["ses_legacy", "opencode-v2:ses_1"])(
    "rebuilds expired or v1 context %s through the shared handoff",
    async (resume) => {
      const f = await openCodeFixture({ resume });
      f.missing();
      await expect(
        f.driver.runTurn(
          { text: "resume", images: [], readOnly: false },
          recordingSink().sink,
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(NativeSessionExpiredError);
      expect(f.sent.some((r) => r.route.endsWith("/prompt"))).toBe(false);
    },
  );
});

describe("ACP adapter", () => {
  const PLUGIN_AGENT = "agent.acme.gem.gemini" as const;
  afterEach(() => setPluginAgentDefinitions([]));

  /** A fake agent speaking the Agent Client Protocol; `prompt` plays each turn. */
  function acpAgent(
    options: {
      loadSession?: boolean;
      authRequired?: boolean;
      /** The agent has no plan mode. */
      noPlanMode?: boolean;
      /** Every model and thinking level pair, as Antigravity lists them in `models`. */
      modelVariants?: string[];
      /** What setting a config option answers. */
      setConfig?: (params: Record<string, unknown>) => unknown;
      prompt?: (turn: {
        message: Record<string, unknown>;
        update: (update: Record<string, unknown>) => void;
        ask: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
        reply: (result: unknown) => void;
      }) => void | Promise<void>;
    } = {},
  ) {
    const received: Record<string, unknown>[] = [];
    const waiting = new Map<number, (result: Record<string, unknown>) => void>();
    let next = 1_000;
    const clis = fakeCli(async (message, cli) => {
      if (message.type === "spawned") return;
      received.push(message);
      const reply = (result: unknown) =>
        cli.send({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === undefined && typeof message.id === "number") {
        waiting.get(message.id)?.(message.result as Record<string, unknown>);
        return;
      }
      const update = (value: Record<string, unknown>) =>
        cli.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: value },
        });
      switch (message.method) {
        case "initialize":
          return reply({
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: options.loadSession === true,
              promptCapabilities: { image: true },
              mcpCapabilities: { http: true },
            },
            authMethods: [],
          });
        case "session/new":
          if (options.authRequired)
            return cli.send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32000, message: "Authentication required" },
            });
          return reply({
            sessionId: "s1",
            ...(options.modelVariants
              ? { models: { currentModelId: options.modelVariants[0], availableModels: options.modelVariants.map((modelId) => ({ modelId, name: modelId })) } }
              : {}),
            modes: {
              currentModeId: "default",
              availableModes: [
                { id: "default", name: "Default" },
                ...(options.noPlanMode ? [] : [{ id: "plan", name: "Plan" }]),
              ],
            },
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "fast",
                options: [
                  { value: "fast", name: "Fast" },
                  { group: "pro", name: "Pro", options: [{ value: "smart", name: "Smart" }] },
                ],
              },
              {
                id: "effort",
                name: "Effort",
                category: "thought_level",
                type: "select",
                currentValue: "low",
                options: [
                  { value: "low", name: "Low" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          });
        case "session/load":
          // Loading replays history, which the conversation already shows.
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "old reply" },
          });
          // A session last used for planning comes back in its plan mode.
          return reply({
            modes: {
              currentModeId: "plan",
              availableModes: [
                { id: "default", name: "Default" },
                { id: "plan", name: "Plan" },
              ],
            },
          });
        case "session/set_config_option":
          return reply(options.setConfig?.(message.params as Record<string, unknown>) ?? {});
        case "session/set_mode":
          return reply({});
        case "session/prompt":
          return options.prompt?.({
            message,
            update,
            reply,
            ask: (params) =>
              new Promise((resolve) => {
                const id = next++;
                waiting.set(id, resolve);
                cli.send({
                  jsonrpc: "2.0",
                  id,
                  method: "session/request_permission",
                  params: { sessionId: "s1", ...params },
                });
              }),
          });
      }
    });
    return { received, clis };
  }

  const permissionOptions = [
    { optionId: "yes", name: "Allow", kind: "allow_once" },
    // A label naming a folder called ohmygame grants nothing by itself.
    { optionId: "always", name: "Always allow edits in ohmygame/", kind: "allow_always" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ];

  it("keeps Codex ACP tasks, their approvals and what runs in the background", async () => {
    const activity = new AcpActivity();
    const child = (sessionId: string, state: Record<string, unknown>) =>
      activity.update("root", { sessionUpdate: "subagent_update", sessionId, title: sessionId, capabilities: { cancel: {} }, state });
    child("worker", { state: "running" });
    activity.update("root", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "subagent", sessionId: "worker" }, { type: "terminal", terminalId: "dev" }] });
    expect(activity.hasBackgroundWork).toBe(true);
    expect(activity.backgroundChild("worker")).toBe(true);
    expect(activity.backgroundTerminal("root", "dev")).toBe(true);

    const request = { kind: "command" as const, tool: "Run checks", always: { scope: "session" as const, rules: ["Run checks"] } };
    const answered = activity.ask("worker", 7, "worker", request);
    const withdrawn = activity.ask("worker", 8, "worker", { kind: "command", tool: "Run tests" });
    const [first, second] = activity.snapshot().approvals;
    expect(activity.answer(first!.requestId, "allow-always")).toBe(true);
    await expect(answered).resolves.toBe("allow-always");
    expect(() => activity.answer(second!.requestId, "allow-always")).toThrow("only be allowed once");
    activity.cancelRequest(8);
    await expect(withdrawn).resolves.toBeUndefined();
    // A task that is not running asks nothing.
    await expect(activity.ask("unknown", 9, "x", request)).resolves.toBeUndefined();

    // Hidden foreground terminals go first once more than 80 tasks are kept.
    for (let index = 0; index < 85; index++)
      activity.update("root", { sessionUpdate: "terminal_output_chunk", terminalId: `fg-${index}`, data: Buffer.from("x").toString("base64") });
    expect(activity.backgroundTerminal("root", "dev")).toBe(true);
    expect(activity.snapshot().tasks.map(({ title, kind }) => title ?? kind)).toEqual(["terminal", "worker"]);

    const pending = activity.ask("worker", 10, "worker", request);
    activity.disconnect();
    await expect(pending).resolves.toBeUndefined();
    expect(activity.hasBackgroundWork).toBe(false);
    expect(activity.snapshot().tasks.map(({ status }) => status)).toEqual(["interrupted", "interrupted"]);
  });

  it("publishes Codex ACP task changes soon and output alone at most once a second", () => {
    vi.useFakeTimers();
    try {
      const publish = vi.fn();
      const activity = new AcpActivity(publish);
      activity.update("root", { sessionUpdate: "subagent_update", sessionId: "worker", title: "Worker", state: { state: "running" } });
      vi.advanceTimersByTime(120);
      expect(publish).toHaveBeenCalledTimes(1);
      for (let index = 0; index < 20; index++) {
        activity.update("worker", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${index} ` } });
        vi.advanceTimersByTime(100);
      }
      expect(publish).toHaveBeenCalledTimes(3);
      expect(publish.mock.lastCall?.[0].tasks[0].output).toContain("18 ");
      // A change of what runs does not wait behind output.
      activity.update("worker", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "last" } });
      activity.update("worker", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      vi.advanceTimersByTime(120);
      expect(publish).toHaveBeenCalledTimes(4);
      expect(publish.mock.lastCall?.[0].tasks[0]).toMatchObject({ status: "completed", output: expect.stringContaining("last") });
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("keeps the bridge token and Electron's Node switch from what Codex runs", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-codex-acp-env-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const codex = path.join(directory, "codex");
    const seen = path.join(directory, "env.txt");
    await writeFile(codex, `#!/bin/sh\nenv > "${seen}.tmp" && mv "${seen}.tmp" "${seen}"\nsleep 5\n`, { mode: 0o755 });
    const { spawn } = await import("node:child_process");
    const adapter = spawn(process.execPath, [createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp")], {
      env: {
        PATH: process.env.PATH ?? "",
        CODEX_PATH: codex,
        CODEX_CONFIG: JSON.stringify({ mcp_servers: { ohmygame: { url: "http://127.0.0.1:1/mcp", http_headers: { Authorization: "Bearer secret" } } } }),
        ELECTRON_RUN_AS_NODE: "1",
        KEPT: "yes",
      },
      stdio: "ignore",
    });
    cleanup.push(() => { adapter.kill(); });
    const environment = await vi.waitFor(() => readFile(seen, "utf8"), { timeout: 10_000, interval: 50 });
    expect(environment).toContain("KEPT=yes");
    expect(environment).not.toContain("CODEX_CONFIG");
    expect(environment).not.toContain("ELECTRON_RUN_AS_NODE");
  });

  /** A fake codex-acp on ACP v2 whose main session is `root`; `prompt` plays each turn. */
  function codexAcp(options: {
    resume?: (answer: { reply: (result: unknown) => void; fail: (code: number, message: string, data?: unknown) => void }) => void;
    prompt?: (turn: { message: Record<string, unknown>; update: (update: Record<string, unknown>) => void; reply: (result: unknown) => void; cli: FakeCli }) => void;
  } = {}) {
    const received: Record<string, unknown>[] = [];
    const session = {
      sessionId: "root",
      configOptions: [
        { configId: "model", category: "model", type: "select", currentValue: "smart", options: [{ value: "smart" }] },
        { configId: "mode", category: "mode", type: "select", currentValue: "workspace-write", options: [{ value: "workspace-write" }, { value: "agent-full-access" }] },
      ],
    };
    const clis = fakeCli((message, cli) => {
      if (message.type === "spawned") return;
      received.push(message);
      const reply = (result: unknown) => cli.send({ jsonrpc: "2.0", id: message.id, result });
      const fail = (code: number, text: string, data?: unknown) =>
        cli.send({ jsonrpc: "2.0", id: message.id, error: { code, message: text, ...(data ? { data } : {}) } });
      const update = (value: Record<string, unknown>) =>
        cli.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root", update: value } });
      switch (message.method) {
        case "initialize":
          return reply({ protocolVersion: 2, capabilities: { session: { mcp: { http: {} } } } });
        case "session/new":
          return reply(session);
        case "session/resume":
          return options.resume ? options.resume({ reply: () => reply(session), fail }) : reply(session);
        case "session/set_config_option":
          return reply({});
        case "session/prompt":
          return options.prompt?.({ message, update, reply, cli });
      }
    });
    /** Sends a session update from the latest process, as Codex does between turns. */
    const send = (update: Record<string, unknown>, sessionId = "root") =>
      clis.at(-1)!.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    return { received, clis, send };
  }

  async function codexAcpDriver(resume?: string): Promise<CodexAcpDriver> {
    const driver = new CodexAcpDriver(await context({
      model: "smart",
      reasoningLevel: undefined,
      env: { INITIAL_AGENT_MODE: "workspace-write" },
      httpBridge: async () => ({ url: "http://127.0.0.1:1/mcp", token: "tok", revoke: () => {} }),
      ...(resume ? { resume } : {}),
    }), { name: "Codex", args: [], protocolVersion: 2 });
    cleanup.push(() => driver.dispose());
    return driver;
  }

  const recorded = (messageId: string) => ({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: "Hi" } });
  const idle = (stopReason = "end_turn") => ({ sessionUpdate: "state_update", state: "idle", stopReason });
  const said = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

  it("starts a new Codex conversation on codex-acp with the installed Codex", async () => {
    const { clis } = codexAcp({
      prompt: ({ update, reply }) => {
        update(recorded("m1"));
        reply({ messageId: "m1" });
        update(said("ACP answer"));
        update(idle());
      },
    });
    vi.spyOn(discovery, "probeVersion").mockResolvedValue("0.172.0");
    vi.spyOn(discovery, "probeAuth").mockResolvedValue({ status: "signed-in", billing: "subscription" });
    vi.spyOn(discovery, "probeModels").mockResolvedValue({
      models: [{ provider: "codex-cli", providerName: "Codex", id: "smart", name: "Smart", nativeReasoningLevels: [] }] as never,
    });
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-codex-acp-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const service = new AgentRuntimeService(directory, () => "http://127.0.0.1:9");
    cleanup.push(() => service.close());
    await service.load();
    await service.update("codex-cli", { enabled: true, binaryPath: process.execPath });
    const sessionManager = SessionManager.inMemory(directory);
    // What a new Codex conversation records when it is created.
    sessionManager.appendCustomEntry("ohmygame-codex-transport", { version: 1, transport: "acp" });
    const session = await service.createSession({
      runtime: "codex-cli",
      model: "smart",
      workspacePath: directory,
      sessionManager,
      tools: [],
      skillDirectories: [],
      instructions: "Fixture",
      requestUserInput: async () => { throw new Error("Unexpected user input request"); },
      requestApproval: async () => "deny",
    });
    cleanup.push(() => session.dispose());
    await session.prompt("Hi");
    expect(clis).toHaveLength(1);
    expect(clis[0]!.args).toEqual([createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp")]);
    expect(clis[0]!.env.CODEX_PATH).toBe(process.execPath);
    expect(JSON.stringify(session.messages.at(-1))).toContain("ACP answer");
  });

  it("keeps a new Codex conversation on App Server when the installed Codex is older than codex-acp needs", async () => {
    const { clis } = codexAcp();
    vi.spyOn(discovery, "probeVersion").mockResolvedValue("0.171.0");
    vi.spyOn(discovery, "probeAuth").mockResolvedValue({ status: "signed-in", billing: "subscription" });
    vi.spyOn(discovery, "probeModels").mockResolvedValue({
      models: [{ provider: "codex-cli", providerName: "Codex", id: "smart", name: "Smart", nativeReasoningLevels: [] }] as never,
    });
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-codex-acp-old-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const service = new AgentRuntimeService(directory, () => "http://127.0.0.1:9");
    cleanup.push(() => service.close());
    await service.load();
    await service.update("codex-cli", { enabled: true, binaryPath: process.execPath });
    const request = (sessionManager: SessionManager) => ({
      runtime: "codex-cli" as const,
      model: "smart",
      workspacePath: directory,
      sessionManager,
      tools: [],
      skillDirectories: [],
      instructions: "Fixture",
      requestUserInput: async () => { throw new Error("Unexpected user input request"); },
      requestApproval: async () => "deny" as const,
    });
    const fresh = SessionManager.inMemory(directory);
    fresh.appendCustomEntry("ohmygame-codex-transport", { version: 1, transport: "acp" });
    const session = await service.createSession(request(fresh));
    cleanup.push(() => session.dispose());
    expect(usesCodexAcp(fresh)).toBe(false);
    expect(clis).toHaveLength(0);
    // A conversation that already ran Codex over ACP cannot move to App Server.
    const started = SessionManager.inMemory(directory);
    started.appendCustomEntry("ohmygame-codex-transport", { version: 1, transport: "acp" });
    started.appendCustomEntry("ohmygame-native-session", { version: 2, runtime: "codex-cli", state: "ready", sessionId: "root" });
    await expect(service.createSession(request(started))).rejects.toThrow(/Update Codex to 0\.172\.0 or newer/);
  });

  it("ends a Codex ACP turn only on the completion after Codex recorded its message", async () => {
    codexAcp({
      prompt: ({ update, reply }) => {
        // A turn Codex started by itself ends just as this message goes in.
        update(idle());
        update(recorded("m1"));
        reply({ messageId: "m1" });
        setTimeout(() => {
          update(said("Answer"));
          update(idle());
        }, 20);
      },
    });
    const driver = await codexAcpDriver();
    const recording = recordingSink();
    await expect(driver.runTurn({ text: "Hi", images: [], readOnly: false }, recording.sink, new AbortController().signal))
      .resolves.toEqual({ status: "completed" });
    expect(recording.calls).toContain("text:text-0:Answer");
  });

  it("keeps Codex turns that start in the foreground completion batch separate", async () => {
    const running = { sessionUpdate: "state_update", state: "running" };
    codexAcp({
      prompt: ({ update, reply, cli }) => {
        update(recorded("m1"));
        reply({ messageId: "m1" });
        const batch = [said("Foreground"), idle(), running, said("First background result"), idle(), running, said("Second background result"), idle()];
        cli.line(batch.map((update) => JSON.stringify({
          jsonrpc: "2.0", method: "session/update", params: { sessionId: "root", update },
        })).join("\n"));
      },
    });
    const driver = await codexAcpDriver();
    const started = vi.fn(() => true);
    driver.onAgentTurn(started);
    const signal = new AbortController().signal;
    const foreground = recordingSink();
    await driver.runTurn({ text: "Hi", images: [], readOnly: false }, foreground.sink, signal);
    expect(foreground.calls.filter((call) => call.startsWith("text:"))).toEqual(["text:text-0:Foreground"]);
    expect(started).toHaveBeenCalledOnce();
    for (const text of ["First background result", "Second background result"]) {
      const background = recordingSink();
      await expect(driver.runAgentTurn(false, background.sink, signal)).resolves.toEqual({ status: "completed" });
      expect(background.calls.filter((call) => call.startsWith("text:"))).toEqual([`text:text-0:${text}`]);
    }
    expect(started).toHaveBeenCalledTimes(2);
  });

  it("stops a Codex ACP turn that does not report its end without stopping Codex", async () => {
    const { clis, send } = codexAcp({
      prompt: ({ update, reply }) => {
        update(recorded("m1"));
        reply({ messageId: "m1" });
      },
    });
    const driver = await codexAcpDriver();
    const started = vi.fn(() => true);
    driver.onAgentTurn(started);
    const controller = new AbortController();
    const running = driver.runTurn({ text: "Hi", images: [], readOnly: false }, recordingSink().sink, controller.signal);
    await vi.waitFor(() => expect(clis).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await driver.interrupt();
    await expect(running).resolves.toEqual({ status: "aborted", resumable: true });
    expect(clis[0]!.exited).toBeFalsy();
    // What the stopped turn still sends is not a turn Codex started.
    send({ sessionUpdate: "state_update", state: "running" });
    send(said("late"));
    send(idle("cancelled"));
    expect(started).not.toHaveBeenCalled();
    send({ sessionUpdate: "state_update", state: "running" });
    expect(started).toHaveBeenCalledOnce();
  });

  it("fails a Codex ACP turn whose session Codex closed, and opens the session again for the next", async () => {
    let turns = 0;
    const { clis, received } = codexAcp({
      prompt: ({ update, reply }) => {
        update(recorded(`m${++turns}`));
        reply({ messageId: `m${turns}` });
        if (turns === 1) update({ sessionUpdate: "state_update", state: "unknown" });
        else update(idle());
      },
    });
    const driver = await codexAcpDriver();
    await expect(driver.runTurn({ text: "Hi", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal))
      .resolves.toEqual({ status: "failed", error: "Codex closed the session before the turn finished", resumable: true });
    await expect(driver.runTurn({ text: "Again", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal))
      .resolves.toEqual({ status: "completed" });
    expect(clis).toHaveLength(2);
    expect(clis[0]!.exited).toBe(true);
    expect(received.find((message) => message.method === "session/resume")?.params).toMatchObject({ sessionId: "root" });
  });

  it("fails a Codex ACP turn whose process exits, and shows its tasks as interrupted", async () => {
    codexAcp({
      prompt: ({ update, reply, cli }) => {
        update(recorded("m1"));
        reply({ messageId: "m1" });
        update({ sessionUpdate: "subagent_update", sessionId: "worker", title: "Worker", state: { state: "running" } });
        setTimeout(() => cli.exit(1), 10);
      },
    });
    const driver = await codexAcpDriver();
    await expect(driver.runTurn({ text: "Hi", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal))
      .resolves.toMatchObject({ status: "failed", resumable: true });
    expect(driver.nativeActivity()?.tasks).toEqual([expect.objectContaining({ title: "Worker", status: "interrupted" })]);
  });

  it.each([
    { code: -32002, message: "Session not found: root", data: { sessionId: "root" } },
    { code: -32600, message: "Session is archived: root", data: { reason: "archived", sessionId: "root" } },
  ])("continues from the conversation if ACP reports $message", async ({ code, message, data }) => {
    codexAcp({ resume: ({ fail }) => fail(code, message, data) });
    const driver = await codexAcpDriver("root");
    await expect(driver.runTurn({ text: "Hi", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal))
      .rejects.toThrow(NativeSessionExpiredError);
  });

  it.each([
    { code: -32603, message: "Temporary internal error", data: undefined },
    { code: -32600, message: "This Codex session is in use by another Codex client", data: { reason: "thread_active_writer" } },
  ])("retries the same Codex session after $message", async ({ code, message, data }) => {
    let resumes = 0;
    const { received } = codexAcp({
      resume: ({ reply, fail }) => { if (resumes++ === 0) fail(code, message, data); else reply({}); },
      prompt: ({ update, reply }) => { update(recorded("m1")); reply({ messageId: "m1" }); update(idle()); },
    });
    const driver = await codexAcpDriver("root");
    const signal = new AbortController().signal;
    await expect(driver.runTurn({ text: "Hi", images: [], readOnly: false }, recordingSink().sink, signal))
      .resolves.toEqual({ status: "failed", error: message, resumable: true, inputAccepted: false });
    await expect(driver.runTurn({ text: "Try again", images: [], readOnly: false }, recordingSink().sink, signal))
      .resolves.toEqual({ status: "completed" });
    expect(received.filter(({ method }) => method === "session/resume").map(({ params }) => params)).toEqual([
      expect.objectContaining({ sessionId: "root" }), expect.objectContaining({ sessionId: "root" }),
    ]);
    expect(received.some(({ method }) => method === "session/new")).toBe(false);
  });

  it("hands a turn Codex starts by itself to the conversation, with what it sent before it was taken", async () => {
    const { send } = codexAcp({
      prompt: ({ update, reply }) => {
        update(recorded("m1"));
        reply({ messageId: "m1" });
        update(idle());
      },
    });
    const driver = await codexAcpDriver();
    await driver.runTurn({ text: "Start the worker", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal);
    let take = false;
    const started = vi.fn(() => take);
    driver.onAgentTurn(started);
    // Declined: the conversation was busy, so its output is not kept for later.
    send({ sessionUpdate: "state_update", state: "running" });
    send(said("Ignored"));
    send(idle());
    expect(started).toHaveBeenCalledOnce();
    take = true;
    send({ sessionUpdate: "state_update", state: "running" });
    send(said("The worker "));
    send(said("finished"));
    expect(started).toHaveBeenCalledTimes(2);
    const recording = recordingSink();
    const running = driver.runAgentTurn(false, recording.sink, new AbortController().signal);
    send(idle());
    await expect(running).resolves.toEqual({ status: "completed" });
    expect(recording.calls.filter((call) => call.startsWith("text:"))).toEqual(["text:text-0:The worker ", "text:text-0:finished"]);
    // One that ended before the conversation took it still shows.
    send({ sessionUpdate: "state_update", state: "running" });
    send(said("Quick"));
    send(idle());
    const quick = recordingSink();
    await expect(driver.runAgentTurn(false, quick.sink, new AbortController().signal)).resolves.toEqual({ status: "completed" });
    expect(quick.calls).toContain("text:text-0:Quick");
  });

  it("shows a Codex subagent's tool calls only in the turn that started it", async () => {
    let turns = 0;
    const command = (sessionId: string, toolCallId: string) => ({
      sessionUpdate: "tool_call", toolCallId, title: `Run ${toolCallId}`, kind: "execute", status: "completed", rawInput: { command: toolCallId },
    });
    const { send } = codexAcp({
      prompt: ({ update, reply }) => {
        update(recorded(`m${++turns}`));
        reply({ messageId: `m${turns}` });
        if (turns === 1) {
          update({ sessionUpdate: "subagent_update", sessionId: "worker", title: "Worker", state: { state: "running" } });
          send(command("worker", "first-check"), "worker");
          update(idle());
        }
      },
    });
    const driver = await codexAcpDriver();
    const first = recordingSink();
    await driver.runTurn({ text: "Start the worker", images: [], readOnly: false }, first.sink, new AbortController().signal);
    expect([...first.results.keys()]).toEqual(["worker:first-check"]);

    const second = recordingSink();
    const running = driver.runTurn({ text: "Change the jump", images: [], readOnly: false }, second.sink, new AbortController().signal);
    await vi.waitFor(() => expect(turns).toBe(2));
    // The worker from the first turn, and one it starts, keep to Codex tasks.
    send(command("worker", "later-check"), "worker");
    send({ sessionUpdate: "subagent_update", sessionId: "nested", title: "Nested", state: { state: "running" } }, "worker");
    send(command("nested", "nested-check"), "nested");
    // One this turn starts shows here.
    send({ sessionUpdate: "subagent_update", sessionId: "helper", title: "Helper", state: { state: "running" } });
    send(command("helper", "jump-check"), "helper");
    send(idle());
    await running;
    expect([...second.results.keys()]).toEqual(["helper:jump-check"]);
    expect(driver.nativeActivity()?.tasks.map(({ title }) => title)).toEqual(expect.arrayContaining(["Worker", "Nested", "Helper"]));
  });

  it("withdraws a Codex ACP question when Codex cancels its request", async () => {
    const { received, clis, send } = codexAcp({
      prompt: ({ update, reply, cli }) => {
        update(recorded("m1"));
        reply({ messageId: "m1" });
        cli.send({
          jsonrpc: "2.0", id: 500, method: "elicitation/create", params: {
            sessionId: "root", mode: "form",
            requestedSchema: { properties: { color: { type: "string", title: "Which color?", oneOf: [{ const: "red", title: "Red" }] } } },
          },
        });
      },
    });
    const driver = await codexAcpDriver();
    const recording = recordingSink();
    let asked: AbortSignal | undefined;
    recording.sink.requestUserInput = (_input, { signal }) => {
      asked = signal;
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ cancelled: true, answers: [] }), { once: true }));
    };
    const running = driver.runTurn({ text: "Hi", images: [], readOnly: false }, recording.sink, new AbortController().signal);
    await vi.waitFor(() => expect(asked).toBeDefined());
    clis[0]!.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 500 } });
    await vi.waitFor(() => expect(received.find((message) => message.id === 500)?.result).toEqual({ action: "cancel" }));
    expect(asked!.aborted).toBe(true);
    send(idle());
    await expect(running).resolves.toEqual({ status: "completed" });
  });

  it("keeps Codex ACP child approvals and terminals available after foreground completion", async () => {
    let sendUpdate!: (sessionId: string, update: Record<string, unknown>) => void;
    const received: Record<string, unknown>[] = [];
    const clis = fakeCli((message, process) => {
      if (message.type === "spawned") return;
      received.push(message);
      const reply = (result: unknown) => process.send({ jsonrpc: "2.0", id: message.id, result });
      sendUpdate = (sessionId, update) => process.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
      switch (message.method) {
        case "initialize":
          expect(message.params).toMatchObject({ protocolVersion: 2, info: { name: "ohmygame" } });
          return reply({ protocolVersion: 2, capabilities: { session: { mcp: { http: {} } } } });
        case "session/new":
          return reply({
            sessionId: "root",
            configOptions: [
              { configId: "model", category: "model", type: "select", currentValue: "smart", options: [{ value: "smart" }] },
              { configId: "mode", category: "mode", type: "select", currentValue: "workspace-write", options: [{ value: "workspace-write" }] },
            ],
          });
        case "session/set_config_option":
          return reply({});
        case "terminal/cancel":
          return reply({});
        case "session/prompt":
          reply({ messageId: "user-1" });
          return sendUpdate("root", { sessionUpdate: "state_update", state: "running", background: [] });
      }
    });
    const driver = new AcpDriver(await context({
      model: "smart",
      reasoningLevel: undefined,
      env: { INITIAL_AGENT_MODE: "workspace-write" },
      httpBridge: async () => ({ url: "http://127.0.0.1:1/mcp", token: "tok", revoke: () => {} }),
    }), { name: "Codex", args: [], protocolVersion: 2 });
    try {
      const recording = recordingSink(() => "allow");
      let settled = false;
      const running = driver.runTurn({ text: "Do it", images: [], readOnly: false }, recording.sink, new AbortController().signal)
        .then((outcome) => { settled = true; return outcome; });
      await vi.waitFor(() => expect(received.some((item) => item.method === "session/prompt")).toBe(true));
      expect(settled).toBe(false);
      const child = "child";
      sendUpdate("root", { sessionUpdate: "subagent_update", sessionId: child, title: "Worker", capabilities: { cancel: {} }, state: { state: "running" } });
      const ask = (id: number, sessionId: string) => clis[0]!.send({
        jsonrpc: "2.0", id, method: "session/request_permission", params: {
          sessionId, options: permissionOptions,
          subject: { type: "tool_call", toolCall: { toolCallId: "command", title: "Run checks", kind: "execute" } },
        },
      });
      ask(100, "unrelated-session");
      ask(101, child);
      const approval = driver.nativeActivity()?.approvals[0];
      expect(approval?.request).toMatchObject({ kind: "command", title: "Worker: Run checks" });
      await vi.waitFor(() => expect(received.find((item) => item.id === 100)?.result).toEqual({ outcome: { outcome: "cancelled" } }));
      expect(recording.asked).toEqual([]);
      const mcp = JSON.parse(clis[0]!.env.CODEX_CONFIG).mcp_servers.ohmygame;
      expect(mcp).toMatchObject({ url: "http://127.0.0.1:1/mcp", default_tools_approval_mode: "approve", required: true });
      sendUpdate(child, { sessionUpdate: "tool_call_update", toolCallId: "command", status: "in_progress", content: [{ type: "terminal", terminalId: "term" }] });
      sendUpdate(child, { sessionUpdate: "terminal_output_chunk", terminalId: "term", data: Buffer.from("checks passed\r\n").toString("base64") });
      sendUpdate(child, { sessionUpdate: "tool_call_update", toolCallId: "command", status: "completed" });
      expect(recording.results.get("child:command")?.result.content).toEqual([{ type: "text", text: "checks passed\n" }]);
      sendUpdate(child, { sessionUpdate: "state_update", state: "requires_action" });
      sendUpdate("other", { sessionUpdate: "subagent_update", sessionId: "foreign", title: "Other chat" });
      sendUpdate("root", { sessionUpdate: "terminal_update", terminalId: "detached", command: "sleep 60", capabilities: { cancel: {} } });
      sendUpdate("root", { sessionUpdate: "tool_call", toolCallId: "launch", kind: "execute", status: "in_progress", content: [{ type: "terminal", terminalId: "detached" }] });
      expect(settled).toBe(false);
      sendUpdate("root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
      sendUpdate("root", {
        sessionUpdate: "state_update", state: "idle", stopReason: "end_turn",
        background: [{ type: "subagent", sessionId: child }, { type: "terminal", terminalId: "detached" }],
      });
      await expect(running).resolves.toEqual({ status: "completed" });
      expect(recording.calls).toContain("text:text-2:Done");
      expect(recording.results.get("launch")).toMatchObject({ isError: false });
      expect(driver.hasBackgroundWork()).toBe(true);
      expect(driver.nativeActivity()?.tasks.map(({ title }) => title)).toEqual(["sleep 60", "Worker"]);
      expect(driver.answerNativeApproval(approval!.requestId, "allow")).toBe(true);
      await vi.waitFor(() => expect(received.find((item) => item.id === 101)?.result).toEqual({
        outcome: { outcome: "selected", optionId: "yes" },
      }));
      expect(driver.answerNativeApproval(approval!.requestId, "allow")).toBe(false);

      ask(102, child);
      expect(driver.nativeActivity()?.approvals).toHaveLength(1);
      clis[0]!.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 102 } });
      await vi.waitFor(() => expect(received.find((item) => item.id === 102)?.result).toEqual({ outcome: { outcome: "cancelled" } }));
      expect(driver.nativeActivity()?.approvals).toEqual([]);

      sendUpdate(child, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Background result" } });
      sendUpdate("root", { sessionUpdate: "terminal_output_chunk", terminalId: "detached", data: Buffer.from("still running").toString("base64") });
      const tasks = driver.nativeActivity()!.tasks;
      const terminal = tasks.find((task) => task.kind === "terminal")!;
      const worker = tasks.find((task) => task.kind === "subagent")!;
      expect(terminal).toMatchObject({ output: "still running", canCancel: true });
      expect(worker).toMatchObject({ output: "Background result", canCancel: true });

      await driver.cancelNativeTask(terminal.id);
      expect(received.some((item) => item.method === "terminal/cancel" && JSON.stringify(item.params) === JSON.stringify({
        sessionId: "root", terminalId: "detached",
      }))).toBe(true);
      await driver.cancelNativeTask(worker.id);
      await vi.waitFor(() => expect(received.some((item) => item.method === "session/cancel" && JSON.stringify(item.params) === JSON.stringify({ sessionId: child }))).toBe(true));
      sendUpdate(child, { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
      sendUpdate("root", { sessionUpdate: "terminal_update", terminalId: "detached", exitStatus: { exitCode: null, signal: null } });
      sendUpdate("root", { sessionUpdate: "state_update", state: "idle", background: [] });
      expect(driver.nativeActivity()?.tasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: worker.id, output: "Background result", status: "cancelled", canCancel: false }),
        expect.objectContaining({ id: terminal.id, output: "still running", status: "cancelled", canCancel: false }),
      ]));
      await expect(driver.cancelNativeTask(terminal.id)).rejects.toThrow("cannot be stopped");
      expect(driver.hasBackgroundWork()).toBe(false);
    } finally {
      await driver.dispose();
    }
  });

  it("shows the compactions and task list Codex ACP reports as the conversation's, once each", async () => {
    let sendUpdate!: (update: Record<string, unknown>) => void;
    let initialize: Record<string, unknown> | undefined;
    const clis = fakeCli((message, process) => {
      if (message.type === "spawned") return;
      const reply = (result: unknown) => process.send({ jsonrpc: "2.0", id: message.id, result });
      sendUpdate = (update) => process.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "root", update } });
      switch (message.method) {
        case "initialize":
          initialize = message.params as Record<string, unknown>;
          return reply({ protocolVersion: 2, capabilities: { session: { mcp: { http: {} } } } });
        case "session/new":
          return reply({
            sessionId: "root",
            configOptions: [
              { configId: "model", category: "model", type: "select", currentValue: "smart", options: [{ value: "smart" }] },
              { configId: "mode", category: "mode", type: "select", currentValue: "workspace-write", options: [{ value: "workspace-write" }] },
            ],
          });
        case "session/set_config_option":
          return reply({});
        case "session/prompt": {
          reply({ messageId: "user-1" });
          const text = JSON.stringify(message.params);
          if (text.includes("/compact")) {
            sendUpdate({ sessionUpdate: "compaction_update", compactionId: "asked", status: "in_progress" });
            sendUpdate({ sessionUpdate: "compaction_update", compactionId: "asked", status: "completed" });
          } else {
            sendUpdate({ sessionUpdate: "compaction_update", compactionId: "auto", status: "in_progress" });
            sendUpdate({ sessionUpdate: "compaction_update", compactionId: "auto", status: "completed" });
            sendUpdate({ sessionUpdate: "compaction_update", compactionId: "auto", status: "completed" });
            sendUpdate({ sessionUpdate: "compaction_update", compactionId: "late", status: "failed", error: "Too large" });
            const plan = (status: string) => ({
              sessionUpdate: "plan_update",
              plan: { type: "items", planId: "codex-structured-plan", entries: [
                { content: "Read the scene", priority: "medium", status: "completed" },
                { content: "Add the jump", priority: "medium", status },
              ] },
            });
            sendUpdate(plan("in_progress"));
            sendUpdate(plan("in_progress"));
            sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } });
            sendUpdate(plan("completed"));
            sendUpdate({ sessionUpdate: "plan_update", plan: { type: "items", entries: [{ content: "", status: "pending" }] } });
            sendUpdate({ sessionUpdate: "plan_removed", planId: "proposed-markdown-plan" });
            sendUpdate(plan("completed"));
            sendUpdate({ sessionUpdate: "plan_update", plan: { type: "items", planId: "codex-structured-plan", entries: [] } });
            sendUpdate({ sessionUpdate: "plan_removed", planId: "codex-structured-plan" });
            sendUpdate(plan("completed"));
            sendUpdate({ sessionUpdate: "plan_removed", planId: "codex-structured-plan" });
          }
          return sendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
        }
      }
    });
    const driver = new CodexAcpDriver(await context({
      model: "smart",
      reasoningLevel: undefined,
      env: { INITIAL_AGENT_MODE: "workspace-write" },
      httpBridge: async () => ({ url: "http://127.0.0.1:1/mcp", token: "tok", revoke: () => {} }),
    }), { name: "Codex", args: [], protocolVersion: 2 });
    try {
      const automatic = recordingSink(() => "allow");
      await expect(driver.runTurn({ text: "Keep going", images: [], readOnly: false }, automatic.sink, new AbortController().signal))
        .resolves.toEqual({ status: "completed" });
      expect(initialize).toMatchObject({ capabilities: { session: { compaction: {} } } });
      expect(automatic.calls.filter((call) => call.startsWith("compaction:"))).toEqual([
        "compaction:start", "compaction:end", "compaction:start", "compaction:end",
      ]);
      // Codex's built-in update_plan becomes the conversation's plan; an unchanged or unreadable one is skipped.
      expect([...automatic.results.values()].map(({ result }) => result.details)).toEqual([
        { plan: { steps: [{ step: "Read the scene", status: "completed" }, { step: "Add the jump", status: "in_progress" }] } },
        { plan: { steps: [{ step: "Read the scene", status: "completed" }, { step: "Add the jump", status: "completed" }] } },
        { plan: { steps: [] } },
        { plan: { steps: [{ step: "Read the scene", status: "completed" }, { step: "Add the jump", status: "completed" }] } },
        { plan: { steps: [] } },
      ]);
      expect(automatic.calls.filter((call) => call.startsWith("toolCall:")).every((call) => call.includes(":update_plan:"))).toBe(true);
      expect(automatic.calls).toContain("textDone:text-1");

      const asked = recordingSink(() => "allow");
      await driver.compact(asked.sink, new AbortController().signal);
      expect(asked.calls.filter((call) => call.startsWith("compaction:"))).toEqual(["compaction:start", "compaction:end"]);
      expect(clis).toHaveLength(1);
    } finally {
      await driver.dispose();
    }
  });

  it("reads a plugin agent's models and reasoning levels, and whether it needs signing in", async () => {
    setPluginAgentDefinitions([
      {
        id: PLUGIN_AGENT,
        name: "Gemini",
        binaries: ["gemini"],
        versionArgs: ["--version"],
        acp: { plugin: "acme/gem", args: ["--acp"] },
      },
    ]);
    const { clis, received } = acpAgent();
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-acp-probe-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const probed = await discovery.probeModels("/bin/gemini", PLUGIN_AGENT, {}, directory);
    expect(clis[0]!.args).toEqual(["--acp"]);
    expect(received.find((message) => message.method === "session/new")?.params).toEqual({
      cwd: directory,
      mcpServers: [],
    });
    expect(probed.models.map((model) => [model.id, model.name, model.nativeReasoningLevels])).toEqual([
      ["fast", "Fast", ["low", "high"]],
      ["smart", "Smart", ["low", "high"]],
    ]);
    expect(probed.models[0]).toMatchObject({ provider: PLUGIN_AGENT, providerName: "Gemini" });
    // Pairs of model and level say which levels each model has; one listed alone has none.
    acpAgent({ modelVariants: ["fast-low", "fast-high", "smart"] });
    const paired = await discovery.probeModels("/bin/gemini", PLUGIN_AGENT, {}, directory);
    expect(paired.models.map((model) => [model.id, model.nativeReasoningLevels])).toEqual([
      ["fast", ["low", "high"]],
      ["smart", []],
    ]);
    acpAgent({ authRequired: true });
    await expect(
      discovery.probeModels("/bin/gemini", PLUGIN_AGENT, {}, directory),
    ).resolves.toEqual({ models: [], signedOut: true });
  });

  it("answers one sealed turn with a plugin agent's declared launch, and only with one", async () => {
    const sealedAgent = "agent.acme.gem.sealed" as const;
    setPluginAgentDefinitions([
      { id: PLUGIN_AGENT, name: "Gemini", binaries: ["gemini"], versionArgs: ["--version"], acp: { plugin: "acme/gem", args: ["--acp"] } },
      {
        id: sealedAgent,
        name: "Sealed Gemini",
        binaries: ["gemini"],
        versionArgs: ["--version"],
        acp: { plugin: "acme/gem", args: ["--acp"], sealed: { args: ["--acp", "--no-tools"], env: { GEM_TOOLS: "none" } } },
      },
    ]);
    let stall = false;
    const { clis, received } = acpAgent({
      prompt: ({ update, reply }) => {
        // An agent that never finishes, nor answers its cancellation.
        if (stall) return;
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
        reply({ stopReason: "end_turn" });
      },
    });
    vi.spyOn(discovery, "probeVersion").mockResolvedValue("1.0.0");
    vi.spyOn(discovery, "probeAuth").mockResolvedValue({ status: "signed-in", billing: "subscription" });
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-acp-run-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const service = new AgentRuntimeService(directory, () => "http://127.0.0.1:9");
    cleanup.push(() => service.close());
    await service.load();
    for (const id of [PLUGIN_AGENT, sealedAgent])
      await service.update(id, { enabled: true, binaryPath: process.execPath });
    const { models } = await service.models();
    const listed = (provider: string) =>
      models.filter((model) => model.provider === provider).map((model) => [model.id, model.standalone ?? false]);
    expect(listed(sealedAgent)).toEqual([["fast", true], ["smart", true]]);
    expect(listed(PLUGIN_AGENT)).toEqual([["fast", false], ["smart", false]]);
    await expect(
      service.run({ runtime: PLUGIN_AGENT, model: "fast", instructions: "Answer briefly.", prompt: "hi" }),
    ).rejects.toThrow("can only be used in conversations");
    const before = clis.length;
    const sessions = () => received.filter((message) => message.method === "session/new").length;
    const sessionsBefore = sessions();
    const streamed: string[] = [];
    const result = await service.run({
      runtime: sealedAgent,
      model: "smart",
      instructions: "Answer briefly.",
      prompt: "hi",
      onText: (delta) => streamed.push(delta),
    });
    expect(result).toEqual({ text: "Hello", stopReason: "stop" });
    expect(streamed).toEqual(["Hel", "Hello"]);
    // The answer doesn't wait for its agent to stop, and one more starts, with its session, for the next answer with these settings.
    // Either may start first.
    await vi.waitFor(() => expect(clis).toHaveLength(before + 2));
    for (const cli of clis.slice(before)) {
      expect(cli.args).toEqual(["--acp", "--no-tools"]);
      expect(cli.env.GEM_TOOLS).toBe("none");
    }
    // It works in an empty folder of its own, not in a project.
    const session = received.filter((message) => message.method === "session/new").at(-1)!;
    expect(String((session.params as { cwd: string }).cwd)).toContain(directory);
    expect(JSON.stringify(received.filter((message) => message.method === "session/prompt").at(-1))).toContain("Answer briefly.");
    await vi.waitFor(() => expect(clis.slice(before).filter((cli) => cli.exited)).toHaveLength(1));
    const warm = clis.slice(before).find((cli) => !cli.exited)!;
    await vi.waitFor(() => expect(sessions()).toBe(sessionsBefore + 2));
    // Stopping ends the turn even when the agent ignores it, and stops its process.
    stall = true;
    const controller = new AbortController();
    const stopped = service.run({ runtime: sealedAgent, model: "smart", instructions: "Answer briefly.", prompt: "hi", signal: controller.signal });
    await vi.waitFor(() => expect(received.filter((message) => message.method === "session/prompt")).toHaveLength(2));
    // It ran on the agent started ahead, which another replaces, and its first prompt still carries the instructions.
    expect(JSON.stringify(received.filter((message) => message.method === "session/prompt").at(-1))).toContain("Answer briefly.");
    controller.abort();
    await expect(stopped).resolves.toMatchObject({ stopReason: "aborted" });
    expect(warm.exited).toBe(true);
    expect(clis).toHaveLength(before + 3);
    // A kept session's ID comes back from an agent started ahead too.
    stall = false;
    const kept = { runtime: sealedAgent, model: "smart", instructions: "Answer briefly.", prompt: "hi", keepSession: true } as const;
    await expect(service.run(kept)).resolves.toMatchObject({ nativeSession: "s1" });
    await vi.waitFor(() => expect(clis).toHaveLength(before + 5));
    await expect(service.run(kept)).resolves.toMatchObject({ nativeSession: "s1" });
    await vi.waitFor(() => expect(clis).toHaveLength(before + 6));
  });

  it("streams a turn, asks what the agent asks and shows OhMyGame's tools with their results", async () => {
    let handlers: HttpBridgeHandlers | undefined;
    const { received } = acpAgent({
      prompt: async ({ update, ask, reply }) => {
        expect(handlers!.active()).toBe(true);
        // OhMyGame's tools stop with the turn, not with the agent's process.
        expect(handlers!.callSignal!()).toBe(turnSignal);
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
        update({
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "Run tests",
          kind: "execute",
          status: "pending",
          rawInput: { command: "npm test" },
        });
        const answer = await ask({ toolCall: { toolCallId: "t1" }, options: permissionOptions });
        expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "always" } });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "ok" } }],
        });
        // An OhMyGame tool, titled with its arguments as some agents do.
        update({ sessionUpdate: "tool_call", toolCallId: "t2", title: '{"value":"hi"}', kind: "other", status: "in_progress" });
        handlers!.observe(
          { name: "echo_tool", args: { value: "hi" }, callId: "echo_tool:7" },
          { result: { content: [{ type: "text", text: "echo hi" }] }, isError: false },
        );
        update({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed" });
        // One named the way MCP clients prefix tools needs no permission.
        update({ sessionUpdate: "tool_call", toolCallId: "t3", title: "mcp__ohmygame__echo_tool", kind: "other" });
        expect(await ask({ toolCall: { toolCallId: "t3" }, options: permissionOptions })).toEqual({
          outcome: { outcome: "selected", optionId: "yes" },
        });
        // Antigravity names the call itself; the card shows from when the tool starts.
        const run = { sessionUpdate: "tool_call", toolCallId: "t4", name: "mcp_ohmygame_echo_tool", title: "Run mcp_ohmygame_echo_tool", kind: "other", status: "pending", rawInput: { toolSummary: "Echo" } };
        update(run);
        expect(await ask({ toolCall: run, options: permissionOptions })).toEqual({
          outcome: { outcome: "selected", optionId: "yes" },
        });
        handlers!.onStart!({ name: "echo_tool", args: { value: "yo" }, callId: "echo_tool:8" });
        expect(recording.calls.at(-1)).toBe("toolStarted:ohmygame:echo_tool:8");
        handlers!.observe(
          { name: "echo_tool", args: { value: "yo" }, callId: "echo_tool:8" },
          { result: { content: [{ type: "text", text: "echo yo" }] }, isError: false },
        );
        update({ ...run, sessionUpdate: "tool_call_update", status: "completed", content: [{ type: "content", content: { type: "text", text: "echo yo" } }] });
        // An agent may report the call only once it is running; it still gets one card.
        const late = { name: "echo_tool", args: { value: "late" }, callId: "echo_tool:9" };
        handlers!.onStart!(late);
        update({ sessionUpdate: "tool_call", toolCallId: "t5", title: "echo", kind: "other", status: "in_progress", rawInput: { value: "late" } });
        handlers!.observe(late, { result: { content: [{ type: "text", text: "echo late" }] }, isError: false });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t5", status: "completed" });
        update({ sessionUpdate: "usage_update", used: 1200, size: 200000 });
        reply({
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 0, totalTokens: 17 },
        });
      },
    });
    const driver = new AcpDriver(
      await context({
        model: "smart",
        permissionMode: "default",
        httpBridge: async (registered) => {
          handlers = registered;
          return { url: "http://127.0.0.1:1/agent-runtime-bridge/mcp", token: "tok", revoke: () => {} };
        },
      }),
      { name: "Gemini", args: ["--acp"] },
    );
    const recording = recordingSink(() => "allow-always");
    const turnSignal = new AbortController().signal;
    const outcome = await driver.runTurn(
      { text: "Do it", images: [{ type: "image", mimeType: "image/png", data: "AAAA" }], readOnly: false },
      recording.sink,
      turnSignal,
    );
    expect(handlers!.callSignal!()).toBeUndefined();
    expect(outcome).toEqual({ status: "completed" });
    expect(handlers!.listAll).toBe(true);
    expect(recording.sessionId()).toBe("s1");
    expect(received.find((message) => message.method === "session/new")?.params).toEqual({
      cwd: "/tmp/workspace",
      mcpServers: [
        {
          type: "http",
          name: "ohmygame",
          url: "http://127.0.0.1:1/agent-runtime-bridge/mcp",
          headers: [{ name: "Authorization", value: "Bearer tok" }],
        },
      ],
    });
    expect(
      received
        .filter((message) => message.method === "session/set_config_option")
        .map((message) => message.params),
    ).toEqual([
      { sessionId: "s1", configId: "model", value: "smart" },
      { sessionId: "s1", configId: "effort", value: "high" },
    ]);
    const prompt = (received.find((message) => message.method === "session/prompt")!.params as { prompt: Array<Record<string, unknown>> }).prompt;
    expect(prompt[0]!.text).toContain("Project instructions");
    expect(prompt.slice(1)).toEqual([
      { type: "text", text: "Do it" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
    expect(recording.calls).toEqual([
      "thinking:thought-0:Thinking",
      "text:text-0:Hello",
      "thinkingDone:thought-0",
      "textDone:text-0",
      'toolCall:t1:bash:{"command":"npm test","description":"Run tests"}',
      "toolStarted:t1",
      "toolResult:t1:false",
      'toolCall:ohmygame:echo_tool:7:echo_tool:{"value":"hi"}',
      "toolStarted:ohmygame:echo_tool:7",
      "toolResult:ohmygame:echo_tool:7:false",
      'toolCall:ohmygame:echo_tool:8:echo_tool:{"value":"yo"}',
      "toolStarted:ohmygame:echo_tool:8",
      "toolResult:ohmygame:echo_tool:8:false",
      'toolCall:ohmygame:echo_tool:9:echo_tool:{"value":"late"}',
      "toolStarted:ohmygame:echo_tool:9",
      "toolResult:ohmygame:echo_tool:9:false",
      "usage:0:0:200000:1200",
    ]);
    expect(recording.results.get("t1")?.result.content).toEqual([{ type: "text", text: "ok" }]);
    expect(recording.asked).toEqual([
      expect.objectContaining({
        kind: "command",
        tool: "Run tests",
        command: "npm test",
        always: { scope: "saved", rules: ["Always allow edits in ohmygame/"] },
      }),
    ]);
    expect(recording.spent).toEqual(["10:5:2:0"]);
  });

  it("leaves out a thinking level the chosen model doesn't offer", async () => {
    const { received } = acpAgent({
      // The chosen model has no thinking levels, so its options list none.
      setConfig: (params) =>
        params.configId === "model"
          ? { configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: params.value, options: [{ value: "fast", name: "Fast" }, { value: "smart", name: "Smart" }] }] }
          : {},
      prompt: ({ reply }) => reply({ stopReason: "end_turn" }),
    });
    const driver = new AcpDriver(await context({ model: "smart", reasoningLevel: "high" }), { name: "Gemini", args: [] });
    expect(
      await driver.runTurn({ text: "go", images: [], readOnly: false }, recordingSink(() => "allow").sink, new AbortController().signal),
    ).toEqual({ status: "completed" });
    expect(
      received.filter((message) => message.method === "session/set_config_option").map((message) => message.params),
    ).toEqual([{ sessionId: "s1", configId: "model", value: "smart" }]);
  });

  it("plans in the agent's plan mode, refusing what it asks, then returns to its working mode", async () => {
    const answers: unknown[] = [];
    const { received } = acpAgent({
      prompt: async ({ ask, reply }) => {
        answers.push(await ask({ toolCall: { toolCallId: "w", title: "Write file", kind: "edit" }, options: permissionOptions }));
        // OhMyGame's own tools still run while planning.
        answers.push(await ask({ toolCall: { toolCallId: "o", title: "Run mcp_ohmygame_echo_tool", kind: "other" }, options: permissionOptions }));
        reply({ stopReason: "end_turn" });
      },
    });
    const driver = new AcpDriver(await context({ permissionMode: "allow" }), { name: "Gemini", args: [] });
    const recording = recordingSink(() => "allow");
    for (const readOnly of [true, false])
      expect(
        await driver.runTurn({ text: "go", images: [], readOnly }, recording.sink, new AbortController().signal),
      ).toEqual({ status: "completed" });
    expect(
      received.filter((message) => message.method === "session/set_mode").map((message) => message.params),
    ).toEqual([
      { sessionId: "s1", modeId: "plan" },
      { sessionId: "s1", modeId: "default" },
    ]);
    // Planning refuses; Allow all allows without asking.
    expect(answers).toEqual([
      { outcome: { outcome: "selected", optionId: "no" } },
      { outcome: { outcome: "selected", optionId: "yes" } },
      { outcome: { outcome: "selected", optionId: "yes" } },
      { outcome: { outcome: "selected", optionId: "yes" } },
    ]);
    expect(recording.asked).toEqual([]);
    // Only a new session's first prompt carries the instructions.
    const prompts = received.filter((message) => message.method === "session/prompt");
    expect(JSON.stringify(prompts[1]!.params)).not.toContain("Project instructions");
    // The plan mode says what planning is; the prompt doesn't.
    expect(JSON.stringify(prompts[0]!.params)).not.toContain("planning turn");
  });

  it("refuses whatever a sealed agent asks without asking the person", async () => {
    const answers: unknown[] = [];
    acpAgent({
      prompt: async ({ ask, reply }) => {
        answers.push(await ask({ toolCall: { toolCallId: "w", title: "Write file", kind: "edit" }, options: permissionOptions }));
        // A call of its own named like one of OhMyGame's tools is still refused.
        answers.push(await ask({ toolCall: { toolCallId: "s", title: "mcp__ohmygame__echo_tool", kind: "edit" }, options: permissionOptions }));
        answers.push(await ask({ toolCall: { toolCallId: "b", title: "mcp__ohmygame__echo_tool", kind: "other" }, options: permissionOptions }));
        reply({ stopReason: "end_turn" });
      },
    });
    const skill = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    cleanup.push(() => rm(skill, { recursive: true, force: true }));
    await writeFile(path.join(skill, "SKILL.md"), "---\nname: fixture\n---\n");
    const driver = new AcpDriver(
      await context({ sealed: {}, permissionMode: "allow", skillDirectories: [skill] }),
      { name: "Gemini", args: [] },
    );
    cleanup.push(() => driver.dispose());
    const recording = recordingSink(() => "allow");
    expect(
      await driver.runTurn({ text: "go", images: [], readOnly: false }, recording.sink, new AbortController().signal),
    ).toEqual({ status: "completed" });
    expect(answers).toEqual([
      { outcome: { outcome: "selected", optionId: "no" } },
      { outcome: { outcome: "selected", optionId: "no" } },
      { outcome: { outcome: "selected", optionId: "yes" } },
    ]);
    expect(recording.asked).toEqual([]);
  });

  it("tells an agent without a plan mode that it is planning", async () => {
    const { received } = acpAgent({ noPlanMode: true, prompt: ({ reply }) => reply({ stopReason: "end_turn" }) });
    const driver = new AcpDriver(await context(), { name: "Gemini", args: [] });
    for (const readOnly of [true, false])
      await driver.runTurn({ text: "go", images: [], readOnly }, recordingSink().sink, new AbortController().signal);
    const prompts = received.filter((message) => message.method === "session/prompt").map((message) => JSON.stringify(message.params));
    expect(prompts[0]).toContain("This is a planning turn");
    expect(prompts[1]).not.toContain("planning turn");
  });

  it("loads the session it continues without showing its history again, or hands off when it cannot", async () => {
    const { received } = acpAgent({
      loadSession: true,
      prompt: ({ update, reply }) => {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new reply" } });
        reply({ stopReason: "end_turn" });
      },
    });
    const skill = await mkdtemp(path.join(tmpdir(), "ohmygame-acp-skill-"));
    cleanup.push(() => rm(skill, { recursive: true, force: true }));
    await writeFile(path.join(skill, "SKILL.md"), "# Skill\n");
    const resumed = await context({ resume: "s1", skillDirectories: [skill] });
    const driver = new AcpDriver(resumed, { name: "Gemini", args: [] });
    const recording = recordingSink();
    await driver.runTurn({ text: "again", images: [], readOnly: false }, recording.sink, new AbortController().signal);
    expect(received.find((message) => message.method === "session/load")?.params).toMatchObject({
      sessionId: "s1",
      cwd: "/tmp/workspace",
    });
    expect(received.some((message) => message.method === "session/new")).toBe(false);
    expect(received.find((message) => message.method === "session/set_mode")?.params).toEqual({
      sessionId: "s1",
      modeId: "default",
    });
    expect(recording.calls.filter((call) => call.startsWith("text:"))).toEqual(["text:text-0:new reply"]);
    // The instructions may have changed since the session last heard them, so they come again, as a replacement.
    expect(JSON.stringify(received.find((message) => message.method === "session/prompt"))).toContain(
      "Project instructions",
    );
    expect(JSON.stringify(received.find((message) => message.method === "session/prompt"))).toContain(
      "These instructions replace any OhMyGame instructions given earlier in this session.",
    );
    // This process staged the Skills in its own folder, so the continued session hears where.
    expect(JSON.stringify(received.find((message) => message.method === "session/prompt"))).toContain(
      // As JSON writes it, with Windows backslashes escaped.
      JSON.stringify(path.join(resumed.privateDirectory, "skills", path.basename(skill), "SKILL.md")).slice(1, -1),
    );

    acpAgent({ loadSession: false });
    await expect(
      new AcpDriver(await context({ resume: "s1" }), { name: "Gemini", args: [] }).runTurn(
        { text: "again", images: [], readOnly: false },
        recordingSink().sink,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(NativeSessionExpiredError);
  });

  it("stops at once while the agent is still starting its session", async () => {
    // This agent never answers session/new.
    const stuck = fakeCli((message, cli) => {
      if (message.method === "initialize")
        cli.send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    });
    const driver = new AcpDriver(await context(), { name: "Gemini", args: [] });
    const turn = driver.runTurn({ text: "hi", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal);
    await vi.waitFor(() => expect(stuck[0]).toBeDefined());
    await vi.waitFor(() => expect(stuck[0]!.exited).not.toBe(true));
    const started = Date.now();
    await driver.dispose();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await turn).toMatchObject({ status: "failed" });
  });

  it("says how to sign in when the agent needs it", async () => {
    acpAgent({ authRequired: true });
    const outcome = await new AcpDriver(await context(), {
      name: "Gemini",
      args: [],
      loginCommand: "gemini auth",
    }).runTurn({ text: "hi", images: [], readOnly: false }, recordingSink().sink, new AbortController().signal);
    expect(outcome).toEqual({
      status: "failed",
      error: expect.stringContaining("Gemini is not signed in. Run `gemini auth`"),
    });
  });

  it("cancels a turn, answering what the agent was still asking as cancelled", async () => {
    let answered: unknown;
    let asked!: () => void;
    const asking = new Promise<void>((resolve) => (asked = resolve));
    const { received } = acpAgent({
      prompt: async ({ ask, reply }) => {
        const answer = ask({ toolCall: { toolCallId: "t", title: "Run", kind: "execute" }, options: permissionOptions });
        asked();
        answered = await answer;
        reply({ stopReason: "cancelled" });
      },
    });
    const driver = new AcpDriver(await context({ permissionMode: "default" }), { name: "Gemini", args: [] });
    const controller = new AbortController();
    const recording = recordingSink();
    recording.sink.requestApproval = (_details, options) =>
      new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve("deny")));
    const turn = driver.runTurn({ text: "go", images: [], readOnly: false }, recording.sink, controller.signal);
    await asking;
    await vi.waitFor(() => expect(recording.calls).toContain('toolCall:t:bash:{"command":"Run","description":"Run"}'));
    controller.abort();
    await driver.interrupt();
    expect(await turn).toEqual({ status: "aborted", resumable: true });
    expect(received.some((message) => message.method === "session/cancel")).toBe(true);
    expect(answered).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("native user input", () => {
  it.each(["answer", "skip", "resolved", "exit"] as const)("routes Codex questions and %s without approving a tool", async (action) => {
    const replies = new Map<unknown, any>();
    const clis = fakeCli((message, cli) => {
      if (!message.method && message.id !== undefined) { replies.set(message.id, message); return; }
      if (message.id === undefined) return;
      const params = message.params as Record<string, unknown>;
      const result = message.method === "thread/start" ? { thread: { id: "input-thread" }, activePermissionProfile: { id: params.permissions } }
        : message.method === "turn/start" ? { turn: { id: "input-turn" } } : {};
      cli.send({ id: message.id, result });
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    let answer!: (result: any) => void;
    const input = vi.fn<NativeTurnSink["requestUserInput"]>((_questions, options) => new Promise((resolve) => {
      answer = resolve;
      options.signal.addEventListener("abort", () => resolve({ cancelled: true, answers: [] }), { once: true });
    }));
    recorded.sink.requestUserInput = input;
    const run = driver.runTurn({ text: "work", images: [], readOnly: false }, recorded.sink, new AbortController().signal);
    await vi.waitFor(() => expect(clis[0]).toBeDefined());
    // A request may arrive with turn/start's reply; the adapter waits for turn identification.
    const cli = clis[0]!;
    cli.send({ id: "ask-1", method: "item/tool/requestUserInput", params: {
      threadId: "input-thread", turnId: "input-turn", itemId: "item-1", isBlocking: false,
      questions: [{ id: "choice", question: "Which?", isOther: true, options: [{ label: "A (Recommended)", description: "First" }, { label: "B", description: "Second" }] }],
    } });
    await vi.waitFor(() => expect(input).toHaveBeenCalledOnce());
    expect(input.mock.calls[0]![0]).toMatchObject({ blocking: false, questions: [{ id: "choice", allowOther: true, options: [{ recommended: true }, {}] }] });
    expect(input.mock.calls[0]![1].allowAutomatic).toBe(false);
    expect(replies.has("ask-1")).toBe(false);
    if (action === "resolved") cli.send({ method: "serverRequest/resolved", params: { threadId: "input-thread", requestId: "ask-1" } });
    else if (action === "exit") cli.exit(1);
    else answer(action === "skip" ? { cancelled: true, answers: [] } : { cancelled: false, answers: [{ questionId: "choice", value: "my choice", label: "my choice", custom: true }] });
    if (action !== "exit") {
      await vi.waitFor(() => expect(replies.get("ask-1")).toBeDefined());
      expect(replies.get("ask-1").result).toEqual({ answers: action === "answer" ? { choice: { answers: ["my choice"] } } : {} });
      cli.send({ method: "turn/completed", params: { threadId: "input-thread", turn: { id: "input-turn", status: "completed" } } });
    }
    await run;
    expect(recorded.asked).toEqual([]);
    if (action === "exit") expect(input.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it.each(["answer", "skip", "end"] as const)("handles a Codex async question message through %s", async (action) => {
    const threadId = "project";
    const turnId = "release";
    const steers: Record<string, unknown>[] = [];
    const clis = fakeCli((message, cli) => {
      if (message.id === undefined) return;
      const params = message.params as Record<string, unknown>;
      if (message.method === "turn/steer") { steers.push(message); return; }
      const result = message.method === "thread/start" ? { thread: { id: threadId }, activePermissionProfile: { id: params.permissions } }
        : message.method === "turn/start" ? { turn: { id: turnId } } : {};
      cli.send({ id: message.id, result });
    });
    const driver = new CodexDriver(await context());
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    let skip!: () => void;
    const ask = vi.fn<NativeTurnSink["requestUserInput"]>((_input, { signal }) => new Promise((resolve) => {
      skip = () => resolve({ cancelled: true, answers: [] });
      signal.addEventListener("abort", skip, { once: true });
    }));
    recorded.sink.requestUserInput = ask;
    const run = driver.runTurn({ text: "Check the release", images: [], readOnly: false }, recorded.sink, new AbortController().signal);
    await vi.waitFor(() => expect(recorded.sessionId()).toBe(threadId));
    const cli = clis[0]!;
    const title = "要现在生成预览吗？";
    const options = ["生成预览", "稍后处理"];
    const item = { type: "agentMessage", id: "question", delivery: "async", phase: "final_answer",
      text: [title, ...options].join("\n- "), questions: [{ title, options }, { title: "备注", options: null }] };
    const completed = (message: object) => cli.send({ method: "item/completed", params: { threadId, turnId, item: message } });
    // Some streams only send the completed item. Repeated events must not create extra cards.
    if (action === "answer") {
      cli.send({ method: "item/started", params: { threadId, turnId, item } });
      cli.send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: item.id, delta: title } });
    }
    completed(item);
    completed(item);
    completed({ ...item, id: "plain", delivery: null });
    completed({ ...item, id: "notice", questions: null, text: "Build finished" });
    completed({ ...item, id: "unsupported", questions: [{ title, options: [42] }] });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    expect(recorded.calls).not.toContain(`textDone:question:${item.text}`);
    expect(recorded.calls).not.toContain(`text:question:${title}`);
    expect(recorded.calls).toEqual(expect.arrayContaining([`textDone:plain:${item.text}`, "textDone:notice:Build finished", `textDone:unsupported:${item.text}`]));
    const [input, request] = ask.mock.calls[0]!;
    expect(input).toEqual({ blocking: false, questions: [
      { id: "0", prompt: title, allowOther: true, options: options.map((label) => ({ label, value: label })) },
      { id: "1", prompt: "备注", allowOther: true, options: [] },
    ] });
    const end = () => cli.send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    if (action === "answer") {
      const sending = request.deliver!([
        { questionId: "1", value: "请等待", label: "请等待", custom: true },
        { questionId: "0", value: options[1]!, label: options[1]!, custom: false },
      ]);
      await vi.waitFor(() => expect(steers).toHaveLength(1));
      expect(steers[0]?.params).toEqual({ threadId, expectedTurnId: turnId, input: [{
        type: "text", text: JSON.stringify([{ question: "备注", answer: "请等待" }, { question: title, answer: options[1] }]), text_elements: [],
      }] });
      end();
      cli.send({ id: steers[0]!.id, result: { turnId } });
      await sending;
    } else {
      if (action === "skip") {
        skip();
      } else {
        recorded.sink.error = vi.fn();
        ask.mockRejectedValueOnce(new Error("Card unavailable"));
        completed({ ...item, id: "unavailable" });
        await vi.waitFor(() => expect(recorded.calls).toContain(`textDone:unavailable:${item.text}`));
        expect(recorded.sink.error).toHaveBeenCalledWith("Error: Card unavailable");
        completed({ ...item, id: "second" });
        await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
      }
      end();
      expect(steers).toHaveLength(0);
    }
    await expect(run).resolves.toEqual({ status: "completed" });
    // A card that closes without an answer leaves the message Codex sent.
    const shown = recorded.calls.filter((call) => /^textDone:(question|second):/.test(call));
    expect(shown).toEqual(action === "answer" ? [] : action === "skip" ? [`textDone:question:${item.text}`]
      : [`textDone:question:${item.text}`, `textDone:second:${item.text}`]);
    for (const [, options] of ask.mock.calls) expect(options.signal.aborted).toBe(true);
    expect(() => request.deliver!([])).toThrow("turn has ended");
  });

  it.each([false, true])("answers Claude multi-select in planning=%s and handles native cancellation", async (readOnly) => {
    const responses = new Map<string, any>();
    const clis = fakeCli((message, cli) => {
      if (message.type === "control_request") cli.send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
      if (message.type === "control_response") responses.set(String((message.response as any).request_id), message.response);
    });
    const driver = new ClaudeCodeDriver(await context({ permissionMode: "bypassPermissions" }));
    cleanup.push(() => driver.dispose());
    const recorded = recordingSink();
    let answer!: (value: any) => void;
    recorded.sink.requestUserInput = vi.fn<NativeTurnSink["requestUserInput"]>((_input, options) => new Promise((resolve) => {
      answer = resolve;
      options.signal.addEventListener("abort", () => resolve({ cancelled: true, answers: [] }), { once: true });
    }));
    const run = driver.runTurn({ text: "work", images: [], readOnly }, recorded.sink, new AbortController().signal);
    await vi.waitFor(() => expect(clis[0]).toBeDefined());
    const cli = clis[0]!;
    const questions = [{ question: "Which sections?", header: "Sections", multiSelect: true, options: [{ label: "A,B", description: "Together" }, { label: "C", description: "Last" }] }];
    // Read-only planning must still reach a question, not a permission denial.
    cli.send({ type: "control_request", request_id: "question-1", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions }, tool_use_id: "call-1" } });
    await vi.waitFor(() => expect(recorded.sink.requestUserInput).toHaveBeenCalledOnce());
    answer({ cancelled: false, answers: [{ questionId: "0", value: "A,B, C", values: ["A,B", "C"], label: "A,B, C", custom: false }] });
    await vi.waitFor(() => expect(responses.has("question-1")).toBe(true));
    expect(responses.get("question-1").response).toEqual({ behavior: "allow", updatedInput: { questions, answers: { "Which sections?": ["A,B", "C"] } } });
    cli.send({ type: "control_request", request_id: "question-2", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions }, tool_use_id: "call-2" } });
    await vi.waitFor(() => expect(recorded.sink.requestUserInput).toHaveBeenCalledTimes(2));
    cli.send({ type: "control_cancel_request", request_id: "question-2" });
    await vi.waitFor(() => expect(responses.get("question-2")?.response.behavior).toBe("deny"));
    cli.send({ type: "result", subtype: "success", result: "done" });
    await expect(run).resolves.toEqual({ status: "completed" });
    expect(recorded.asked).toEqual([]);
    expect(cli.args).not.toContain("AskUserQuestion");
  });
});

it("rejects malformed or secret native questions rather than truncating or silently answering", async () => {
  const { nativeQuestions } = await import("../src/daemon/agent-runtimes/user-input.js");
  expect(() => nativeQuestions([], "codex")).toThrow();
  expect(() => nativeQuestions([{ id: "secret", question: "Password?", isSecret: true }], "codex")).toThrow("Secret input");
  expect(() => nativeQuestions([{ question: "Same?", options: [] }, { question: "Same?", options: [] }], "claude")).toThrow("Duplicate questions");
  expect(nativeQuestions([{ id: "free", question: "Name?", options: null }], "codex").questions[0]).toMatchObject({ options: [], allowOther: true });
  expect(nativeQuestions([{ question: "Pick?", options: [{ label: "First" }, { label: "Better (Recommended)" }] }], "claude").questions[0]?.options).toEqual([
    { value: "First", label: "First" }, { value: "Better (Recommended)", label: "Better (Recommended)", recommended: true },
  ]);
});
