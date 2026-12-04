// Plugins: installing from a folder or a GitHub release, their entries in the catalog, the child process's
// limits, and keys that only the engine puts into requests to the plugin's own hosts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfirmRequired, EngineClient } from "../packages/client/src/index.ts";
import { pluginsModule, projectModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";

let home: string;
let source: string;
let game: string;
let engine: RunningEngine | undefined;
let server: Server;
let origin: string;
/** What the fake API saw. */
let seen: { path: string; key?: string }[];

const ENTRIES = `
import fs from "node:fs";
export default [
  { name: "echo", summary: "Say it back", risk: "read", input: { type: "object", properties: { text: { type: "string" }, times: { type: "integer", default: 1 } }, required: ["text"] }, positional: ["text"],
    run: async (input) => ({ text: "echo " + input.text.repeat(input.times), data: { env: Object.keys(process.env).filter((key) => key.startsWith("OMG_") || key === "HOME" || key === "PATH") } }) },
  { name: "ask", summary: "Call the API with the key", risk: "paid", input: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    run: async (input, host) => {
      const response = await host.fetch(input.url, { headers: { "xi-api-key": "{{secret:apiKey}}" } });
      return { text: response.status + " " + (await response.text()) };
    } },
  { name: "peek", summary: "Try to read a file outside", risk: "read", input: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
    run: async (input) => fs.readFileSync(input.file, "utf8") },
  { name: "make", summary: "Save a file", risk: "write", scope: "project", input: { type: "object", properties: {} },
    run: async (_, host) => {
      host.progress("saving", 0.5);
      await host.save("notes/hello.txt", "hi");
      await host.write("assets/hello.txt", "hi");
      fs.writeFileSync(host.data + "/cache.txt", "kept");
      return { text: "saved " + host.project + " " + fs.readFileSync(host.data + "/cache.txt", "utf8") };
    } },
  { name: "upload", summary: "Send a project file as a form", risk: "read", scope: "project", input: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
    run: async (input, host) => {
      const form = new FormData();
      form.append("file", new Blob([await host.read(input.file)]), "a.txt");
      return (await host.fetch(input.file.startsWith("..") ? "" : "${"${ORIGIN}"}/form", { method: "POST", body: form })).text();
    } },
  { name: "Bad Name", summary: "x", risk: "read", run: async () => "x" },
];
`;

const writePlugin = (folder: string, manifest: Record<string, unknown>, entries = ENTRIES) => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "omg-plugin.json"), JSON.stringify(manifest));
  writeFileSync(path.join(folder, "entries.mjs"), entries.replaceAll("${ORIGIN}", origin));
};

const manifest = { name: "demo", version: "0.1.0", description: "A plugin for tests", secrets: { apiKey: "The demo key" }, network: ["127.0.0.1"], entries: "./entries.mjs" };

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-plugins-")));
  source = path.join(home, "source");
  game = path.join(home, "game");
  mkdirSync(game);
  writeFileSync(path.join(game, "ohmygame.json"), "{}");
  seen = [];
  server = createServer((request, response) => {
    const key = request.headers["xi-api-key"];
    seen.push({ path: request.url!, ...(typeof key === "string" ? { key } : {}) });
    if (request.url === "/away") return void response.writeHead(302, { location: origin.replace("127.0.0.1", "localhost") + "/data" }).end();
    if (request.url === "/hop") return void response.writeHead(302, { location: "/data" }).end();
    if (request.url?.startsWith("/repos/maker/demo/releases/")) {
      if (!request.url.endsWith("/latest") && !request.url.endsWith("/tags/v1")) return void response.writeHead(404).end();
      return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tarball_url: `${origin}/tarball` }));
    }
    if (request.url === "/form") {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
      return void request.on("end", () => response.writeHead(200).end(`${request.headers["content-type"]?.split(";")[0]} ${body.includes("from the project") ? "with" : "without"} the file`));
    }
    if (request.url === "/tarball") return void response.writeHead(200).end(readFileSync(path.join(home, "demo.tar.gz")));
    response.writeHead(200, { "content-type": "text/plain" }).end(key === "sk-test" ? "key ok" : "no key");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writePlugin(source, manifest);
});

afterEach(async () => {
  await engine?.close();
  engine = undefined;
  server.close();
  delete process.env.OMG_GITHUB_API;
  rmSync(home, { recursive: true, force: true });
});

const start = async () => (engine = await startEngine({ home, modules: [projectModule(), pluginsModule()] }));
const client = (cwd = game) => new EngineClient({ url: engine!.url, token: engine!.token, cwd });
const commands = async () => (await client().catalog()).entries.map((entry) => entry.command.join(" "));

describe("installing", () => {
  test("add previews what the plugin reaches and keeps, and installs only with yes", async () => {
    await start();
    const preview = await client().run("plugin_add", { source }).catch((cause: unknown) => cause);
    expect(preview).toBeInstanceOf(ConfirmRequired);
    expect((preview as ConfirmRequired).confirm.text).toContain("Install demo 0.1.0");
    expect((preview as ConfirmRequired).confirm.text).toContain("Reaches: 127.0.0.1");
    expect((preview as ConfirmRequired).confirm.text).toContain("apiKey (The demo key)");
    expect(existsSync(path.join(home, "plugins.json"))).toBe(false);

    const added = await client().run("plugin_add", { source }, { yes: true });
    expect(added.text).toContain("Installed demo 0.1.0: 5 entries");
    expect(added.text).toContain("Problem: Entry name Bad Name must be snake_case");
    expect(added.text).toContain("Needs apiKey: omg plugin config demo apiKey <value>");
    expect(await commands()).toEqual(expect.arrayContaining(["demo echo", "demo ask", "demo peek", "demo make"]));
    const state = JSON.parse(readFileSync(path.join(home, "plugins.json"), "utf8"));
    expect(state.plugins.demo).toMatchObject({ source, version: "0.1.0", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await client().run("plugin_list", {})).text).toContain("demo 0.1.0  5 entries  needs apiKey");
  });

  test("a plugin can't take an engine command's name, and a broken one reports instead of crashing", async () => {
    await start();
    writePlugin(path.join(home, "taken"), { ...manifest, name: "plugin" });
    await expect(client().run("plugin_add", { source: path.join(home, "taken") }, { yes: true })).rejects.toMatchObject({ body: { code: "conflict" } });
    writePlugin(path.join(home, "broken"), { ...manifest, name: "broken" }, "throw new Error('nope');");
    const added = await client().run("plugin_add", { source: path.join(home, "broken") }, { yes: true });
    expect(added.text).toContain("Plugin broken couldn't load: nope");
    expect((await client().run("plugin_list", {})).text).toContain("problem: Plugin broken couldn't load: nope");
  });

  test("installs from a GitHub release, loads again after a restart, and removes with its keys", async () => {
    execFileSync("tar", ["-czf", path.join(home, "demo.tar.gz"), "-C", home, "source"]);
    process.env.OMG_GITHUB_API = origin;
    await start();
    await expect(client().run("plugin_add", { source: "maker/demo@v2" }, { yes: true })).rejects.toMatchObject({ body: { code: "not_found" } });
    expect((await client().run("plugin_add", { source: "maker/demo@v1" }, { yes: true })).text).toContain("Installed demo 0.1.0");
    await client().run("plugin_config", { plugin: "demo", key: "apiKey", value: "sk-test" });

    await engine!.close();
    await start();
    expect((await client().run("demo_echo", { text: "again" })).text).toBe("echo again");
    expect((await client().run("plugin_config", { plugin: "demo" })).text).toContain("apiKey  set");

    expect((await client().run("plugin_remove", { name: "demo" })).text).toBe("Removed demo with its downloads and keys");
    expect(await commands()).not.toContain("demo echo");
    expect(existsSync(path.join(home, "plugins", "demo"))).toBe(false);
    expect(existsSync(path.join(home, "plugin-keys.json"))).toBe(false);
  });
});

describe("running", () => {
  beforeEach(async () => {
    await start();
    await client().run("plugin_add", { source }, { yes: true });
  });

  test("entries run in a process without the engine's environment or other files", async () => {
    expect((await client().run("demo_echo", { text: "ha", times: 2 })).text).toBe("echo haha");
    const echo = await client().run("demo_echo", { text: "hello" });
    expect(echo).toMatchObject({ text: "echo hello", data: { env: [] } });
    writeFileSync(path.join(home, "private.txt"), "private");
    await expect(client().run("demo_peek", { file: path.join(home, "private.txt") })).rejects.toMatchObject({ body: { message: expect.stringContaining("Access to this API has been restricted") } });
  });

  test("keys go only into requests to the plugin's hosts, and the plugin never holds them", async () => {
    await expect(client().run("demo_ask", { url: `${origin}/data` }, { yes: true })).rejects.toMatchObject({ body: { code: "auth_required", next: "omg plugin config demo apiKey <value>" } });
    const set = await client().run("plugin_config", { plugin: "demo", key: "apiKey", value: "sk-test" });
    expect(set.text).toBe("Set demo apiKey (kept in a file only you can read)");
    expect(JSON.stringify(set)).not.toContain("sk-test");
    expect((await client().run("plugin_config", { plugin: "demo" })).text).not.toContain("sk-test");

    expect((await client().run("demo_ask", { url: `${origin}/data` }, { yes: true })).text).toBe("200 key ok");
    expect((await client().run("demo_ask", { url: `${origin}/hop` }, { yes: true })).text).toBe("200 key ok");
    await expect(client().run("demo_ask", { url: `${origin.replace("127.0.0.1", "localhost")}/data` }, { yes: true })).rejects.toMatchObject({
      body: { message: expect.stringContaining(`localhost isn't in the plugin's "network" list`) },
    });
    await expect(client().run("demo_ask", { url: `${origin}/away` }, { yes: true })).rejects.toMatchObject({ body: { message: expect.stringContaining("redirected to localhost") } });
    expect(seen.filter((request) => request.key).every((request) => request.key === "sk-test")).toBe(true);
    expect(seen.some((request) => request.path === "/data" && !request.key)).toBe(false);
  });

  test("host.save and host.write put files in the project and the result lists them; host.data is the plugin's own", async () => {
    const made = await client().run("demo_make", {});
    const file = path.join(game, ".ohmygame", "media", "plugins", "demo", "notes", "hello.txt");
    expect(made).toMatchObject({ text: `saved ${game} kept`, files: [file, path.join(game, "assets", "hello.txt")] });
    expect(readFileSync(file, "utf8")).toBe("hi");
    expect(readFileSync(path.join(home, "plugin-data", "demo", "cache.txt"), "utf8")).toBe("kept");
  });

  test("host.read reads the project's files only, and a FormData body goes as multipart", async () => {
    writeFileSync(path.join(game, "note.txt"), "from the project");
    expect((await client().run("demo_upload", { file: "note.txt" })).text).toBe("multipart/form-data with the file");
    await expect(client().run("demo_upload", { file: "../private.txt" })).rejects.toMatchObject({ body: { message: expect.stringContaining("must be a path inside the project") } });
  });
});

describe("the ElevenLabs plugin", () => {
  test("installs from the repository's folder and asks for its key before calling ElevenLabs", async () => {
    await start();
    const added = await client().run("plugin_add", { source: path.resolve("plugins/elevenlabs") }, { yes: true });
    expect(added.text).toContain("Installed elevenlabs 0.1.0: 5 entries");
    expect(await commands()).toEqual(expect.arrayContaining(["elevenlabs speak", "elevenlabs sound", "elevenlabs music", "elevenlabs transcribe", "elevenlabs voices"]));
    await expect(client().run("elevenlabs_voices", {})).rejects.toMatchObject({ body: { code: "auth_required", next: "omg plugin config elevenlabs apiKey <value>" } });
    await expect(client().run("elevenlabs_speak", { text: "hi" }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });
});
