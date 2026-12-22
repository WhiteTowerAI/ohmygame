import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { acpDriver, acpInitializeTimeoutMessage } from "../packages/engine/src/chat/acp.ts";
import { cleanTerminalOutput, type DriverSink } from "../packages/engine/src/chat/driver.ts";
import type { AgentSpec } from "../packages/engine/src/plugins/manifest.ts";
import en from "../apps/web/src/locales/en.ts";
import zhCN from "../apps/web/src/locales/zh-CN.ts";
import { describeAcpInitTimeout, parseAcpInitTimeout } from "../apps/web/src/pages/acp-error.ts";
import { writeProgram } from "./fakes.ts";

const CODEBUDDY_SPEC: AgentSpec = {
  id: "codebuddy",
  title: "CodeBuddy Code",
  driver: "acp",
  command: "codebuddy",
  args: ["--acp"],
  install: {
    command: "npm install -g @tencent-ai/codebuddy-code",
    url: "https://www.codebuddy.ai/docs/cli/installation",
    signIn: "codebuddy",
    update: "npm install -g @tencent-ai/codebuddy-code@latest",
  },
};

function makeTranslator(dict: Record<string, unknown>) {
  return (key: string, values?: Record<string, string | number>): string => {
    let cursor: unknown = dict;
    for (const part of key.split(".")) {
      cursor = cursor && typeof cursor === "object" ? (cursor as Record<string, unknown>)[part] : undefined;
    }
    if (typeof cursor !== "string") return key;
    return cursor.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ""));
  };
}

describe("ACP initialize startup timeout diagnostics", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-acp-init-timeout-")));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20 });
  });

  function writeFakeCli(name: string, body: string): string {
    return writeProgram(path.join(dir, name), body);
  }

  test("cleanTerminalOutput strips ANSI escape sequences and control chars and condenses trailing lines", () => {
    const raw = [
      "\x1b]0;CodeBuddy TUI\x07",
      "\x1b[2J\x1b[H",
      "line 1 ignored",
      "  \x1b[31mError:\x1b[0m unknown option '--acp'  ",
      "",
      "\x1b[1;33mRun `codebuddy --help`\x1b[0m\r",
      "Waiting for interactive input...\x08",
    ].join("\n");
    expect(cleanTerminalOutput(raw)).toBe(
      "Error: unknown option '--acp' Run `codebuddy --help` Waiting for interactive input...",
    );
    expect(cleanTerminalOutput("\x1b[2J\x1b[H   \n\r\n")).toBeUndefined();
    expect(cleanTerminalOutput("a".repeat(50), 20)).toBe(`${"a".repeat(19)}…`);
  });

  test("acpInitializeTimeoutMessage includes local CLI command, package-manager-aware update, sign-in, and plugin caveat", () => {
    const npmMsg = acpInitializeTimeoutMessage(CODEBUDDY_SPEC, "/usr/local/bin/codebuddy");
    expect(npmMsg).toContain("Local CodeBuddy Code CLI (`codebuddy --acp`) timed out waiting for ACP initialize");
    expect(npmMsg).toContain("Run `npm install -g @tencent-ai/codebuddy-code@latest` in a terminal to update it, then run `codebuddy` to sign in.");
    expect(npmMsg).toContain("Reinstalling the OhMyGame plugin does not update the local CLI.");

    const bunMsg = acpInitializeTimeoutMessage(CODEBUDDY_SPEC, "/Users/alice/.bun/bin/codebuddy", "Please log in first");
    expect(bunMsg).toContain("Run `bun add -g @tencent-ai/codebuddy-code@latest` in a terminal to update it");
    expect(bunMsg).toContain("CLI output: Please log in first");
  });

  test("models(), commands(), and start().send() surface actionable diagnosis and non-JSON stdout when CLI hangs on initialize", async () => {
    const hungBannerCli = writeFakeCli(
      "fake-codebuddy-tui",
      [
        'process.stdout.write("\\u001b[36mCodeBuddy interactive TUI v0.1.0\\u001b[0m\\n");',
        'process.stdout.write("\\u001b[33mPlease sign in via browser before continuing...\\u001b[0m");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const driver = acpDriver(CODEBUDDY_SPEC, { program: hungBannerCli, initTimeoutMs: 1200 });

    await expect(driver.models({ cwd: dir, env: {} })).rejects.toThrow(
      /Local CodeBuddy Code CLI \(`codebuddy --acp`\) timed out waiting for ACP initialize[\s\S]*npm install -g @tencent-ai\/codebuddy-code@latest[\s\S]*Reinstalling the OhMyGame plugin does not update the local CLI\. CLI output: CodeBuddy interactive TUI v0\.1\.0 Please sign in via browser before continuing\.\.\./,
    );

    await expect(driver.commands!({ cwd: dir, env: {} })).rejects.toThrow(
      /Local CodeBuddy Code CLI \(`codebuddy --acp`\) timed out waiting for ACP initialize/,
    );

    const outcomes: Parameters<DriverSink["ended"]>[0][] = [];
    let settled!: () => void;
    const done = new Promise<void>((resolve) => {
      settled = resolve;
    });
    const sink: DriverSink = {
      session() {},
      text() {},
      tool() {},
      confirm: async () => "no",
      questions: async () => undefined,
      ended(outcome) {
        outcomes.push(outcome);
        settled();
      },
      exited() {},
    };

    const session = driver.start({ cwd: dir, env: {} }, sink);
    session.send({ text: "hello", images: [] });
    await done;
    await session.close();

    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0]!;
    expect(outcome.signedOut).toBeUndefined();
    expect(outcome.error).toMatch(/^Local CodeBuddy Code CLI \(`codebuddy --acp`\) timed out waiting for ACP initialize/);
    expect(outcome.error).not.toContain("isn't signed in");
    expect(outcome.error).not.toContain("couldn't take the message:");
    expect(outcome.error).toContain("CLI output: CodeBuddy interactive TUI v0.1.0 Please sign in via browser before continuing...");
    expect(outcome.diagnostics).toMatchObject({ provider: "codebuddy" });
  });

  test("parseAcpInitTimeout and describeAcpInitTimeout localize modern and legacy initialize errors in zh-CN and en", () => {
    const tZh = makeTranslator(zhCN as unknown as Record<string, unknown>);
    const tEn = makeTranslator(en as unknown as Record<string, unknown>);

    const modernError = acpInitializeTimeoutMessage(
      CODEBUDDY_SPEC,
      "/opt/homebrew/bin/codebuddy",
      "Error: unknown flag --acp",
    );
    const parsedModern = parseAcpInitTimeout(modernError);
    expect(parsedModern).toEqual({
      title: "CodeBuddy Code",
      command: "codebuddy --acp",
      updateCommand: "npm install -g @tencent-ai/codebuddy-code@latest",
      signInCommand: "codebuddy",
      output: "Error: unknown flag --acp",
    });

    const zhModern = describeAcpInitTimeout(modernError, tZh)!;
    expect(zhModern.title).toBe("本机 CodeBuddy Code 命令行未响应启动请求");
    expect(zhModern.summaryText).toContain("codebuddy --acp");
    expect(zhModern.summaryText).toContain("卸载重装 OhMyGame 插件不会更新本机命令行");
    expect(zhModern.summaryText).toContain("npm install -g @tencent-ai/codebuddy-code@latest");
    expect(zhModern.summaryText).toContain("命令行输出：Error: unknown flag --acp");

    const enModern = describeAcpInitTimeout(modernError, tEn)!;
    expect(enModern.title).toBe("Local CodeBuddy Code CLI didn't respond on startup");
    expect(enModern.summaryText).toContain("Reinstalling the OhMyGame plugin does not update the local CLI.");

    // Exact legacy error shown in user feedback screenshot (`CodeBuddy Code didn't answer initialize`)
    const zhLegacy = describeAcpInitTimeout("CodeBuddy Code didn't answer initialize", tZh, {
      title: "CodeBuddy Code",
      command: "codebuddy --acp",
      updateCommand: "npm install -g @tencent-ai/codebuddy-code@latest",
      signInCommand: "codebuddy",
    })!;
    expect(zhLegacy.title).toBe("本机 CodeBuddy Code 命令行未响应启动请求");
    expect(zhLegacy.command).toBe("codebuddy --acp");
    expect(zhLegacy.updateCommand).toBe("npm install -g @tencent-ai/codebuddy-code@latest");
    expect(zhLegacy.signInCommand).toBe("codebuddy");

    // Legacy chat-turn error persisted in older chat histories
    const parsedWrappedLegacy = parseAcpInitTimeout(
      "CodeBuddy Code couldn't take the message: CodeBuddy Code didn't answer initialize",
    );
    expect(parsedWrappedLegacy).toEqual({ title: "CodeBuddy Code" });

    // Unrelated errors are untouched
    expect(parseAcpInitTimeout("CodeBuddy Code didn't answer session/new")).toBeUndefined();
    expect(describeAcpInitTimeout("Network connection lost", tZh)).toBeUndefined();
  });
});
