// What the engine keeps, it never writes over when this version can't read it (docs/compatibility.md): each
// store gets a file from another version and a damaged one, a change is refused or not written, and the file stays.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { saveReceipt } from "../packages/engine/src/generate/ohmygame/receipts.ts";
import { Later } from "../packages/engine/src/chat/later.ts";
import { Config } from "../packages/engine/src/core/config.ts";
import { Secret } from "../packages/engine/src/core/secrets.ts";
import { UiChoices } from "../packages/engine/src/core/ui.ts";
import { readCustom, saveProvidersState } from "../packages/engine/src/providers/custom.ts";
import { Devices } from "../packages/engine/src/lan/module.ts";
import { McpClients } from "../packages/engine/src/mcp/clients.ts";
import { McpServers } from "../packages/engine/src/mcp/module.ts";
import { ProviderKeys } from "../packages/engine/src/providers/module.ts";
import { WebSearch } from "../packages/engine/src/search/module.ts";
import { install as installSkill, installedIds, recordsAt } from "../packages/engine/src/skills/install.ts";
import { fileProblem } from "../packages/engine/src/core/errors.ts";
import { WebAccess } from "../packages/engine/src/core/web.ts";
import { Telemetry } from "../packages/engine/src/core/telemetry.ts";
import { PluginStore } from "../packages/engine/src/plugins/store.ts";
import { refuseUnreadable, writeStoredAsync } from "../packages/engine/src/core/stored.ts";

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-stored-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 20 }));

const LEFT = /from another version of OhMyGame or damaged, so it was left as it is/;
const hooks = { due() {}, changed() {}, activity() {}, log() {} };

/** Each store: its file, and a change that must not write over it (it throws, or writes nothing). */
const stores: [string, string, () => unknown][] = [
  ["remote job receipts", "ohmygame-receipts.json", () => saveReceipt(home, { key: "clip", kind: "video", remoteJobId: "v1", model: "video", createdAt: Date.now() })],
  ["settings", "config.json", () => new Config(home).set("mcp.server", "off")],
  ["UI choices", "ui.json", () => new UiChoices(home).change({ "omg.language": "en" })],
  ["provider keys", "provider-keys.json", () => new ProviderKeys(home).set("openai", "sk-test")],
  ["search keys", "search-keys.json", () => new WebSearch(home, new Config(home)).setKey("exa", "exa-test")],
  ["custom providers", "providers.json", () => saveProvidersState(home, { custom: [], urls: {}, extraModels: {}, disabled: [], hiddenModels: [] })],
  ["MCP servers", "mcp-servers.json", () => new McpServers(home).save([], {})],
  ["MCP servers' values", "mcp-secrets.json", () => new McpServers(home).save([], {})],
  ["installed skills", "skills.json", () => installSkill(home, { scope: "global" }, { source: "local", skills: [], done() {} }, [], false)],
  ["plugin endpoints", "plugin-endpoints.json", () => {
    const ps = new PluginStore(home, "0.0.0-test");
    refuseUnreadable(ps.readEndpoints(), ps.endpointsFile);
    return ps.writeEndpoints({ demo: { local: { url: "http://127.0.0.1:8188" } } });
  }],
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
  ["telemetry id", "telemetry.json", () => new Telemetry({ home, config: new Config(home), version: "0.0.0-test" }).deviceId()],
  ["plugin dynamic models cache", "plugins-models-cache.json", () => new PluginStore(home, "0.0.0-test").setModelsCache("demo", { version: "0.1.0", sha256: "abc", entries: {} })],
];

describe.each([
  ["from another version", '{"version":99}'],
  ["damaged", '{"version":1,'],
])("a file %s", (_, text) => {
  test.each(stores)("%s are left as they are and the change is refused", async (_name, file, change) => {
    writeFileSync(path.join(home, file), text);
    // Thrown, or rejected by a change that is async.
    await expect(Promise.resolve().then(change)).rejects.toThrow(LEFT);
    expect(readFileSync(path.join(home, file), "utf8")).toBe(text);
  });

  test.each(quiet)("%s are left as they are", async (_name, file, change) => {
    writeFileSync(path.join(home, file), text);
    await change();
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

  // UiChoices serializes concurrent updates and waits out Windows exclusive file holds without blocking or throwing EPERM.
  const ui = new UiChoices(home);
  await ui.change({ theme: "dark" });
  const uiFile = path.join(home, "ui.json");
  const uiHolder = spawn("powershell", ["-NoProfile", "-Command", `$f = [IO.File]::Open('${uiFile}', 'Open', 'ReadWrite', 'None'); 'held'; Start-Sleep -Milliseconds 800; $f.Close()`]);
  const uiHolderDone = new Promise<void>((done) => uiHolder.once("exit", () => done()));
  await new Promise((held) => uiHolder.stdout.once("data", held));
  const writes = Promise.all([ui.change({ sidebar: "wide" }), ui.change({ lang: "zh-CN" })]);
  await ui.close();
  await writes;
  await uiHolderDone;
  expect((await ui.snapshot()).values).toEqual({ theme: "dark", sidebar: "wide", lang: "zh-CN" });
  expect(readdirSync(home).sort()).toEqual(["plugins.json", "ui.json"]);
}, 20_000);

test("UiChoices.close drains in-flight writes and refuses new ones", async () => {
  const ui = new UiChoices(home);
  const first = ui.change({ theme: "dark" });
  const second = ui.change({ lang: "en" });
  await ui.close();
  await Promise.all([first, second]);
  expect((await ui.snapshot()).values).toEqual({ theme: "dark", lang: "en" });
  await expect(ui.change({ sidebar: "narrow" })).rejects.toMatchObject({ code: "cancelled" });
});

test("fileProblem strips temp suffixes without removing numeric filename components", () => {
  const tmpErr = Object.assign(new Error("EACCES"), { code: "EACCES", syscall: "open", path: path.join(home, "ui.json.12345.a1b2c3d4.tmp") });
  expect(fileProblem(tmpErr)).toContain("ui.json");
  expect(fileProblem(tmpErr)).not.toContain("12345");

  const versionedErr = Object.assign(new Error("EBUSY"), { code: "EBUSY", syscall: "rename", path: path.join(home, "level.1.2.12345.a1b2c3d4.tmp") });
  expect(fileProblem(versionedErr)).toContain("level.1.2");
  expect(fileProblem(versionedErr)).not.toContain("12345");
});

describe("secret store locking and fallback", () => {
  const prevKeychain = process.env.OMG_KEYCHAIN;
  const prevPath = process.env.PATH;

  afterEach(() => {
    if (prevKeychain === undefined) delete process.env.OMG_KEYCHAIN;
    else process.env.OMG_KEYCHAIN = prevKeychain;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  });

  test.skipIf(process.platform === "win32")("a locked keyring refuses multi-key writes without wiping existing secrets, and non-strict reads stay uncached", () => {
    const bin = path.join(home, "bin");
    mkdirSync(bin);
    const kept = path.join(home, "keyring");
    const lock = path.join(home, "locked");
    writeFileSync(
      path.join(bin, "secret-tool"),
      `#!/bin/sh
if [ -f "${lock}" ]; then
  echo "GDBus.Error:org.freedesktop.Secret.Error.IsLocked: Cannot unlock collection" >&2
  exit 1
fi
case "$1" in
  store) cat > "${kept}" ;;
  lookup) [ -f "${kept}" ] && cat "${kept}" || exit 1 ;;
  clear) rm -f "${kept}" ;;
esac
`,
    );
    chmodSync(path.join(bin, "secret-tool"), 0o755);
    process.env.PATH = `${bin}:${prevPath ?? ""}`;
    process.env.OMG_KEYCHAIN = "secret-tool";

    const providers = new ProviderKeys(home);
    providers.set("openai", "sk-initial");
    expect(providers.read()).toEqual({ openai: "sk-initial" });
    expect(existsSync(path.join(home, "provider-keys.json"))).toBe(false);

    // Lock the keyring: read-only stays non-throwing, strict writes refuse without creating a fallback file.
    writeFileSync(lock, "1");
    const lockedProviders = new ProviderKeys(home);
    expect(lockedProviders.read()).toEqual({});
    expect(() => lockedProviders.set("anthropic", "sk-second")).toThrow(/Couldn't read existing secrets/);
    expect(() => providers.set("anthropic", "sk-second")).toThrow(/Couldn't read existing secrets/);
    expect(() => new WebSearch(home, new Config(home)).setKey("exa", "exa-key")).toThrow(/Couldn't read existing secrets/);
    expect(() => new McpServers(home).save([], {})).toThrow(/Couldn't read existing secrets/);
    expect(existsSync(path.join(home, "provider-keys.json"))).toBe(false);
    expect(JSON.parse(readFileSync(kept, "utf8"))).toEqual({ openai: "sk-initial" });

    // Once unlocked, the earlier failed read was not cached and subsequent writes merge cleanly.
    rmSync(lock);
    expect(lockedProviders.read()).toEqual({ openai: "sk-initial" });
    lockedProviders.set("anthropic", "sk-second");
    expect(JSON.parse(readFileSync(kept, "utf8"))).toEqual({ openai: "sk-initial", anthropic: "sk-second" });
  });

  test.skipIf(process.platform === "win32")("an unusable keyring (no D-Bus or missing macOS keychain path) still falls back to the private file", () => {
    const bin = path.join(home, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "secret-tool"), '#!/bin/sh\necho "Cannot autolaunch D-Bus without X11 $DISPLAY" >&2\nexit 1\n');
    chmodSync(path.join(bin, "secret-tool"), 0o755);
    process.env.PATH = `${bin}:${prevPath ?? ""}`;
    process.env.OMG_KEYCHAIN = "secret-tool";

    const providers = new ProviderKeys(home);
    providers.set("openai", "sk-fallback");
    expect(providers.keptIn).toBe("a file only you can read");
    expect(JSON.parse(readFileSync(path.join(home, "provider-keys.json"), "utf8"))).toEqual({ openai: "sk-fallback" });

    if (process.platform === "darwin") {
      const macHome = path.join(home, "mac-missing");
      mkdirSync(macHome);
      process.env.OMG_KEYCHAIN = path.join(macHome, "missing.keychain-db");
      const macProviders = new ProviderKeys(macHome);
      macProviders.set("google", "AIza-fallback");
      expect(macProviders.keptIn).toBe("a file only you can read");
      expect(JSON.parse(readFileSync(path.join(macHome, "provider-keys.json"), "utf8"))).toEqual({ google: "AIza-fallback" });
    }
  });

  test("an unreadable secret file (non-ENOENT) refuses strict reads and overwrites without throwing on normal reads", () => {
    process.env.OMG_KEYCHAIN = "file";
    // A directory at the secret path triggers EISDIR on every platform (including Windows and root).
    const dirSecretHome = path.join(home, "eisdir-home");
    mkdirSync(path.join(dirSecretHome, "provider-keys.json"), { recursive: true });
    const dirSecret = new Secret(dirSecretHome, "provider-keys.json", "provider keys");
    expect(dirSecret.read()).toBeUndefined();
    expect(() => dirSecret.read({ strict: true })).toThrow(/Couldn't read existing secrets/);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const file = path.join(home, "provider-keys.json");
      writeFileSync(file, JSON.stringify({ openai: "sk-keep" }), { mode: 0o600 });
      chmodSync(file, 0o000);
      try {
        const providers = new ProviderKeys(home);
        expect(providers.read()).toEqual({});
        expect(() => providers.set("anthropic", "sk-new")).toThrow(/Couldn't read existing secrets/);
      } finally {
        chmodSync(file, 0o600);
      }
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ openai: "sk-keep" });
    }
  });
});
