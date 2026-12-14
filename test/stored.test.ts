// What the engine keeps, it never writes over when this version can't read it (docs/compatibility.md): each
// store gets a file from another version and a damaged one, a change is refused or not written, and the file stays.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Later } from "../packages/engine/src/chat/later.ts";
import { Config } from "../packages/engine/src/core/config.ts";
import { readCustom, saveProvidersState } from "../packages/engine/src/providers/custom.ts";
import { Devices } from "../packages/engine/src/lan/module.ts";
import { McpClients } from "../packages/engine/src/mcp/clients.ts";
import { McpServers } from "../packages/engine/src/mcp/module.ts";
import { ProviderKeys } from "../packages/engine/src/providers/module.ts";
import { WebSearch } from "../packages/engine/src/search/module.ts";
import { install as installSkill, installedIds, recordsAt } from "../packages/engine/src/skills/install.ts";
import { WebAccess } from "../packages/engine/src/core/web.ts";
import { writeStoredAsync } from "../packages/engine/src/core/stored.ts";

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-stored-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 20 }));

const LEFT = /from another version of OhMyGame or damaged, so it was left as it is/;
const hooks = { due() {}, changed() {}, activity() {}, log() {} };

/** Each store: its file, and a change that must not write over it (it throws, or writes nothing). */
const stores: [string, string, () => unknown][] = [
  ["settings", "config.json", () => new Config(home).set("mcp.server", "off")],
  ["provider keys", "provider-keys.json", () => new ProviderKeys(home).set("openai", "sk-test")],
  ["search keys", "search-keys.json", () => new WebSearch(home, new Config(home)).setKey("exa", "exa-test")],
  ["custom providers", "providers.json", () => saveProvidersState(home, { custom: [], urls: {}, extraModels: {}, disabled: [], hiddenModels: [] })],
  ["MCP servers", "mcp-servers.json", () => new McpServers(home).save([], {})],
  ["MCP servers' values", "mcp-secrets.json", () => new McpServers(home).save([], {})],
  ["installed skills", "skills.json", () => installSkill(home, { scope: "global" }, { source: "local", skills: [], done() {} }, [], false)],
  ["scheduled messages", "chat-later.json", () => {
    const later = new Later(home, hooks);
    later.start();
    try {
      later.add("/game", "c1", "hi", Date.now() + 60_000);
    } finally {
      later.stop();
    }
  }],
];
/** Stores written in passing (a port, a count): the change goes on, unwritten. */
const quiet: [string, string, () => unknown][] = [
  ["MCP clients", "mcp-clients.json", () => new McpClients(home, new Config(home)).called("someone")],
  ["web sessions", "web.json", () => new WebAccess(home).listening(4321)],
];

describe.each([
  ["from another version", '{"version":99}'],
  ["damaged", '{"version":1,'],
])("a file %s", (_, text) => {
  test.each(stores)("%s are left as they are and the change is refused", (_name, file, change) => {
    writeFileSync(path.join(home, file), text);
    expect(change).toThrow(LEFT);
    expect(readFileSync(path.join(home, file), "utf8")).toBe(text);
  });

  test.each(quiet)("%s are left as they are", (_name, file, change) => {
    writeFileSync(path.join(home, file), text);
    change();
    expect(readFileSync(path.join(home, file), "utf8")).toBe(text);
  });

  test("paired devices are left as they are", async () => {
    writeFileSync(path.join(home, "devices.json"), text);
    const devices = new Devices(home);
    expect(devices.unreadable).toBe(true);
    expect(devices.list()).toEqual([]);
    expect(readFileSync(path.join(home, "devices.json"), "utf8")).toBe(text);
  });

  test("reading one gives the empty value", () => {
    for (const file of ["config.json", "provider-keys.json", "providers.json", "skills.json"]) writeFileSync(path.join(home, file), text);
    expect(new Config(home).get("mcp.server")).toMatchObject({ from: expect.not.stringMatching("file") });
    expect(new ProviderKeys(home).read()).toEqual({});
    expect(readCustom(home)).toEqual([]);
    expect(recordsAt(home, { scope: "global" })).toEqual({});
    expect(installedIds(home).size).toBe(0);
  });
});

// Another program reading a store without letting it be deleted (an editor, a scan) holds a rename over it on Windows.
test.runIf(process.platform === "win32")("a store held open for a moment is still written, without blocking the engine", async () => {
  const file = path.join(home, "plugins.json");
  writeFileSync(file, "{}\n");
  const holder = spawn("powershell", ["-NoProfile", "-Command", `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep -Milliseconds 1200; $f.Close()`]);
  await new Promise((held) => holder.stdout.once("data", held));
  let ticks = 0;
  const timer = setInterval(() => ticks++, 50);
  await Promise.all([writeStoredAsync(file, { version: 1, first: true }), writeStoredAsync(file, { version: 1, second: true })]);
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(5);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: 1 });
  expect(readdirSync(home)).toEqual(["plugins.json"]);
}, 20_000);
