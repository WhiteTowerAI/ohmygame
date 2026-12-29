// A stand-in for TapTap Maker's CLI (@taptap/maker), for the TapTap Maker plugin's tests: installed where the plugin
// puts the real one, run the same way. Its state is in the folder FAKE_MAKER_STATE names:
//   signed-in        written by `login`; without it `apps` fails as Maker does when signed out
//   broken           `apps` fails, printing a Git address with a token in it (which must never be shown)
//   running          the preview runs
//   servers          a line for each time it started as an MCP server
//   calls            a line for each MCP tool call: its name and arguments
// Commands: lua-lsp doctor, apps, login, init (--create --name | --app-id), preview <action>, git status|sync; none: an MCP server.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const state = process.env.FAKE_MAKER_STATE;
const has = (name) => existsSync(path.join(state, name));
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const PROJECTS = [{ id: "app-1", name: "Lantern" }];

if (args[0] === "lua-lsp") print({ ready: true });
else if (args[0] === "apps") {
  if (has("broken")) {
    print({ error: "clone https://maker:SECRET-TOKEN@git.maker.example/app-1.git failed" });
    process.stderr.write("fatal: https://maker:SECRET-TOKEN@git.maker.example/app-1.git\n");
    process.exit(2);
  }
  if (!has("signed-in")) {
    process.stderr.write("PAT missing: run taptap-maker login\n");
    process.exit(1);
  }
  print(PROJECTS);
} else if (args[0] === "login") {
  print({ step: "login", message: "Open https://maker.taptap.cn/auth?code=SECRET-TOKEN" });
  process.stderr.write("token=SECRET-TOKEN\n");
  writeFileSync(path.join(state, "signed-in"), "");
  print({ step: "done" });
} else if (args[0] === "init") {
  const target = after("--target-dir");
  const id = args.includes("--create") ? "app-2" : after("--app-id");
  print({ step: "app", data: { app_id: id } });
  appendFileSync(path.join(state, "init"), args.includes("--create") ? "create\n" : `${id}\n`);
  appendFileSync(path.join(state, "init-args"), `${args.join(" ")}\n`);
  if (has("fail-init") || existsSync(path.join(target, ".gitignore"))) {
    process.stderr.write("checkout failed: SECRET-TOKEN\n");
    process.exit(1);
  }
  writeFileSync(path.join(target, ".gitignore"), "# Maker\n");
  mkdirSync(path.join(target, ".git", "info"), { recursive: true });
  mkdirSync(path.join(target, ".maker-mcp"), { recursive: true });
  writeFileSync(path.join(target, ".maker-mcp", "config.json"), JSON.stringify({ project_id: id }));
  mkdirSync(path.join(target, "scripts"), { recursive: true });
  writeFileSync(path.join(target, "scripts", "main.lua"), "-- Maker's game\n");
  print({ step: "done" });
} else if (args[0] === "preview") {
  const action = args[1];
  if (action === "start" || action === "refresh") writeFileSync(path.join(state, "running"), "");
  if (action === "stop") rmSync(path.join(state, "running"), { force: true });
  if (action === "status" || action === "logs")
    print({ state: has("running") ? "running" : "stopped", process_alive: has("running"), install_state: "ready", executable: "/fake/runtime", ...(action === "logs" ? { logs: ["[Lua] main.lua loaded", { text: "[Lua] tick" }] } : {}) });
  else print({ ok: true });
} else if (args[0] === "git") {
  const action = args[1];
  if (action === "status") {
    const behind = has("needs-pull") ? 1 : 0;
    print({ status: behind ? "needs_pull" : "up_to_date", aheadCount: 0, behindCount: behind });
  } else if (action === "sync") {
    if (has("sync-conflict")) {
      process.stderr.write("conflict on https://maker:SECRET-TOKEN@git.maker.example/app-1.git\n");
      print({ outcome: "conflict", conflictFiles: ["scripts/main.lua"] });
      process.exit(1);
    }
    if (has("sync-bad")) {
      print({ status: "error", message: "sync failed" });
      process.exit(1);
    }
    if (has("sync-merged")) {
      rmSync(path.join(state, "sync-merged"), { force: true });
      print({ outcome: "merged", pulled: 2 });
      process.exit(0);
    }
    if (has("sync-ahead")) {
      rmSync(path.join(state, "sync-ahead"), { force: true });
      print({ outcome: "ahead" });
      process.exit(0);
    }
    if (has("sync-unavailable")) {
      rmSync(path.join(state, "sync-unavailable"), { force: true });
      print({ outcome: "unavailable" });
      process.exit(0);
    }
    const had = has("needs-pull");
    rmSync(path.join(state, "needs-pull"), { force: true });
    print({ outcome: had ? "updated" : "up_to_date", ...(had ? { pulled: 1 } : {}) });
  } else {
    process.stderr.write(`fake maker: unknown git command ${args.join(" ")}\n`);
    process.exit(64);
  }
} else if (!args.length) {
  appendFileSync(path.join(state, "servers"), `${process.cwd()}\n`);
  const TOOLS = [
    { name: "generate_image", description: "Generate an image into the game's assets", inputSchema: { type: "object", properties: { prompt: { type: "string" }, target_dir: { type: "string" } }, required: ["prompt"] } },
    { name: "maker_status_lite", description: "The Maker project's status", inputSchema: { type: "object", properties: {} } },
    { name: "maker_build_current_directory", description: "Commit, push and build on Maker", inputSchema: { type: "object", properties: { target_dir: { type: "string" } } } },
    { name: "secret_unknown_tool", description: "New unaudited upstream tool", inputSchema: { type: "object", properties: {} } },
  ];
  const RESOURCES = [
    { uri: "maker://ads-integration-guide", name: "Ads Integration Guide", description: "How to integrate TapTap Maker ads", mimeType: "text/markdown" },
  ];
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    const answer = (result) => print({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") answer({ protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "fake-maker", version: "1.0.1" } });
    else if (message.method === "tools/list") answer({ tools: TOOLS });
    else if (message.method === "resources/list") answer({ resources: RESOURCES });
    else if (message.method === "resources/read") {
      const { uri } = message.params ?? {};
      if (uri === "maker://ads-integration-guide") answer({ contents: [{ uri, mimeType: "text/markdown", text: "# Ads Integration Guide\nCall get_ad_config first." }] });
      else print({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `Unknown resource: ${uri}` } });
    } else if (message.method === "tools/call") {
      const { name, arguments: given } = message.params;
      appendFileSync(path.join(state, "calls"), `${name} ${JSON.stringify(given)}\n`);
      if (name === "generate_image") answer({ content: [{ type: "text", text: `Saved assets/lamp.png for "${given.prompt}" in ${given.target_dir}` }] });
      else if (name === "maker_status_lite") answer({ content: [{ type: "text", text: "Nothing to do" }], isError: true });
      else answer({ content: [{ type: "text", text: "Build 7 is ready: https://maker.taptap.cn/app/app-1/build/7" }] });
    }
  });
} else {
  process.stderr.write(`fake maker: unknown command ${args.join(" ")}\n`);
  process.exit(64);
}
