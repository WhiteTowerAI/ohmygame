import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: { quit: vi.fn() } }));
import { MoveOver } from "../src/desktop/move-over.js";
import { moveOver, newOmg } from "../src/daemon/move-over.js";
import { conversationMarkdown } from "../src/renderer/conversation-text.js";
import type { Turn } from "../src/shared/contracts.js";

let home: string;
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("finds the new OhMyGame where its installer puts it, and offers the website where it has no desktop app", async () => {
  home = mkdtempSync(path.join(os.tmpdir(), "move-over-"));
  const mac = new MoveOver(home, "darwin", {});
  expect(mac.appPath()).toBe(path.join(home, ".local", "share", "omg", "OhMyGame.app"));
  expect(mac.state()).toEqual({ status: "ready" });
  mkdirSync(mac.appPath(), { recursive: true });
  expect(new MoveOver(home, "darwin", {}).state()).toEqual({ status: "installed" });

  const windows = new MoveOver(home, "win32", { LOCALAPPDATA: path.join(home, "Local") });
  expect(windows.appPath()).toBe(path.join(home, "Local", "omg", "bin", "omg-desktop.exe"));
  expect(windows.state()).toEqual({ status: "ready" });

  const linux = new MoveOver(home, "linux", {});
  expect(linux.state()).toEqual({ status: "unsupported" });
  await linux.install();
  expect(linux.state()).toEqual({ status: "unsupported" });
});

it.skipIf(process.platform === "win32")("brings projects, keys, custom providers and the proxy over through the new app's omg, once", async () => {
  // The real path: omg init answers with its folder as the system has it (/private/var on macOS).
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "move-over-")));
  expect(newOmg(home, "darwin", {})).toBe(path.join(home, ".local", "share", "omg", "bin", "omg"));
  const data = path.join(home, "data");
  const pi = path.join(home, "pi-agent");
  // The new app's omg, as a script that notes each call (where, what, its stdin) and answers as omg --json does.
  const log = path.join(home, "omg.log");
  const omg = path.join(home, "omg");
  writeFileSync(omg, `#!/bin/sh
input=$(cat)
printf '%s|%s|%s\\n' "$PWD" "$*" "$input" >> "${log}"
case "$*" in
  "provider list"*) echo '{"ok":true,"result":{"data":{"providers":[{"id":"openai","set":false,"title":"OpenAI"},{"id":"deepseek","set":true,"title":"DeepSeek"},{"id":"fal","set":false,"title":"fal"}]}}}' ;;
  init*) printf '{"ok":true,"result":{"data":{"root":"%s"}}}' "$PWD" ;;
  *) echo '{"ok":true,"result":{"data":{}}}' ;;
esac
`);
  chmodSync(omg, 0o755);
  // One project in this app's own folder, one in the person's, and a plugin draft, which stays.
  const own = path.join(data, "projects", "p1", "workspace");
  mkdirSync(path.join(own, "canvas", "boards"), { recursive: true });
  mkdirSync(path.join(own, "node_modules", "x"), { recursive: true });
  mkdirSync(path.join(own, "canvas", "documents"), { recursive: true });
  writeFileSync(path.join(own, "canvas", "index.json"), "{}");
  writeFileSync(path.join(own, "canvas", "boards", "b.json"), "{}");
  writeFileSync(path.join(own, "canvas", "documents", "d.md"), "![hero](../../assets/hero.png)");
  // The game's own file in canvas/, which stays where the game looks for it.
  writeFileSync(path.join(own, "canvas", "renderer.js"), "draw()");
  writeFileSync(path.join(own, "index.html"), "<p>hi</p>");
  const theirs = path.join(home, "Their Game");
  mkdirSync(path.join(theirs, "canvas"), { recursive: true });
  writeFileSync(path.join(theirs, "canvas", "index.json"), "{}");
  writeFileSync(path.join(theirs, "ohmygame.json"), '{"type":"godot"}');
  mkdirSync(pi, { recursive: true });
  writeFileSync(path.join(pi, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "sk-openai" }, deepseek: { type: "api_key", key: "sk-deepseek" }, "github-copilot": { type: "oauth" }, "custom-1": { type: "api_key", key: "sk-mine" } }));
  // Pi's models.json may have comments and trailing commas.
  writeFileSync(path.join(pi, "models.json"), `{ // mine\n"providers": { "custom-1": { "name": "Mine", "baseUrl": "http://127.0.0.1:9/v1", "api": "openai-completions", "models": [{ "id": "m1" }], }, }, }`);
  const upgraded: string[] = [];
  const options = {
    omg,
    home,
    dataDirectory: data,
    piAgentDirectory: pi,
    projects: [
      { id: "p1", name: "Slime: Hop", type: "general", workspacePath: own },
      { id: "p2", name: "Their Game", type: "general", workspacePath: theirs },
      { id: "p3", name: "A plugin", type: "plugin", workspacePath: theirs },
      { id: "p4", name: "Broken", type: "general", workspacePath: theirs },
    ],
    upgradeCanvas: async (project: { id: string }) => {
      if (project.id === "p4") throw new Error("board b is damaged");
      upgraded.push(project.id);
    },
    pluginSecrets: () => [{ plugin: "ohmygame/fal", name: "apiKey", value: "fal-key" }],
    proxy: "http://127.0.0.1:7890",
  };
  // A folder a stopped copy left is nobody's to fill: the next name is taken.
  mkdirSync(path.join(home, "Games", "Slime Hop.moving"), { recursive: true });
  const copied = path.join(home, "Games", "Slime Hop 2");
  // A canvas that can't be brought up to date keeps its project here until the next time.
  expect(await moveOver(options)).toEqual({ projects: [copied, theirs], keys: ["openai", "fal"], providers: ["Mine"], proxy: true, failed: ["Broken: its canvas can't be updated, so it stays here for now (board b is damaged)"] });
  expect(upgraded).toEqual(["p1", "p2"]);
  // Copied out without node_modules, its canvas moved into .ohmygame; the person's own keeps its canvas/ for this app.
  expect(readFileSync(path.join(copied, "index.html"), "utf8")).toBe("<p>hi</p>");
  expect([existsSync(path.join(copied, "node_modules")), existsSync(path.join(copied, "canvas", "index.json")), existsSync(path.join(copied, ".ohmygame", "canvas", "boards", "b.json"))]).toEqual([false, false, true]);
  expect(readFileSync(path.join(copied, "canvas", "renderer.js"), "utf8")).toBe("draw()");
  // A document is a folder deeper, so its links to the project's files are too.
  expect(readFileSync(path.join(copied, ".ohmygame", "canvas", "documents", "d.md"), "utf8")).toBe("![hero](../../../assets/hero.png)");
  expect(JSON.parse(readFileSync(path.join(copied, "ohmygame.json"), "utf8"))).toEqual({ type: "general" });
  expect([existsSync(path.join(theirs, "canvas", "index.json")), existsSync(path.join(theirs, ".ohmygame", "canvas", "index.json"))]).toEqual([true, true]);
  expect(existsSync(path.join(own, "canvas", "index.json"))).toBe(true);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => line.split("|"));
  expect(calls.filter(([, args]) => args!.startsWith("init")).map(([cwd]) => cwd)).toEqual([copied, theirs]);
  // Keys only on stdin, never in the arguments, and only the ones the new app hasn't got.
  expect(calls.every(([, args]) => !args!.includes("sk-") && !args!.includes("fal-key"))).toBe(true);
  expect(calls.filter(([, args]) => args!.startsWith("provider key")).map(([, , input]) => JSON.parse(input!))).toEqual([{ provider: "openai", value: "sk-openai" }, { provider: "fal", value: "fal-key" }]);
  expect(calls.filter(([, args]) => args!.startsWith("provider add")).map(([, , input]) => JSON.parse(input!))).toEqual([{ name: "Mine", url: "http://127.0.0.1:9/v1", api: "openai-completions", models: ["m1"], key: "sk-mine" }]);
  expect(calls.filter(([, args]) => args!.startsWith("config set")).map(([, , input]) => JSON.parse(input!))).toEqual([{ key: "network.proxy", value: "http://127.0.0.1:7890" }]);
  // Again: the projects that came don't come twice.
  expect((await moveOver(options)).projects).toEqual([]);
  expect(JSON.parse(readFileSync(path.join(data, "moved-over.json"), "utf8")).projects).not.toHaveProperty("p4");
});

it("writes a conversation as Markdown: what was said, plans and the tools that ran", () => {
  const turns = [{ id: "t", conversationId: "c", status: "completed", items: [
    { id: "1", turnId: "t", type: "userMessage", text: "make a slime game" },
    { id: "2", turnId: "t", type: "dynamicToolCall", toolCallId: "x", tool: "write", status: "completed" },
    { id: "3", turnId: "t", type: "reasoning", text: "hmm", status: "completed" },
    { id: "4", turnId: "t", type: "agentMessage", text: "Made it.", status: "completed" },
  ] }] as unknown as Turn[];
  expect(conversationMarkdown("Slime", turns, { you: "You", agent: "Agent" })).toBe("# Slime\n\n## You\n\nmake a slime game\n\n> write\n\n## Agent\n\nMade it.\n");
});
