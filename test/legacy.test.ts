// The legacy bridge against a fake old daemon (test/fixtures/fake-legacy.ts).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfirmRequired, EngineClient } from "../packages/client/src/index.ts";
import { legacyModule, projectModule, readPicture, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import type { Catalog, ChatItem } from "../packages/protocol/src/index.ts";
import { listChats } from "../packages/engine/src/chat/store.ts";
import { PICTURE_PNG, writeClaudeChat, writePiChats } from "./old-app.ts";

const fake = path.resolve(import.meta.dirname, "fixtures/fake-legacy.ts");
let home: string;
let game: string;
let engine: RunningEngine;

const client = (cwd = game) => new EngineClient({ url: engine.url, token: engine.token, cwd });
const calls = () => readFileSync(path.join(home, "legacy/calls.log"), "utf8").trim().split("\n");
const commands = async () => ((await (await fetch(`${engine.url}/v1/catalog?settle=10000`, { headers: { authorization: `Bearer ${engine.token}` } })).json()) as Catalog).entries.map((entry) => entry.command.join(" "));
const daemonPid = () => Number(calls().find((line) => line.startsWith("started "))!.split(" ")[1]);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-legacy-")));
  game = path.join(home, "我的游戏");
  mkdirSync(game);
  engine = await startEngine({ home, modules: [projectModule(), legacyModule({ command: { command: [process.execPath, fake], cwd: home } })] });
});

afterEach(async () => {
  await engine.close();
  rmSync(home, { recursive: true, force: true });
});

describe("legacy bridge", () => {
  test("the first run starts the daemon and its tools become commands", async () => {
    const list = await commands();
    expect(list).toEqual(expect.arrayContaining(["legacy gen image", "legacy gen 3d", "legacy projects", "legacy mystery-tool", "legacy status"]));
    // Job tools are Next's own, and the folder picks the project.
    expect(list).not.toContain("legacy wait-job");
    const image = engine.catalog.get("legacy_generate_image")!.descriptor;
    expect(image).toMatchObject({ risk: "paid", scope: "project", positional: ["prompt"] });
    // Old tool names in descriptions become the commands Next users know.
    expect(engine.catalog.get("legacy_mystery_tool")!.descriptor.description).toBe("Something new in the old app. Works like `omg gen image`.");
    // An empty list says why and what to do, instead of `[]`.
    expect((await client().run("legacy_list_projects", {})).text).toContain("The OhMyGame app has no projects yet.");
    writeFileSync(path.join(game, "ohmygame.json"), "{}");
    expect((await client().run("legacy_list_background_removal_models", {})).text).toContain("`omg image cutout <file>`");
  });

  test("a generation says which model it would use and who pays, for the card in a chat", async () => {
    await commands();
    await client().run("project_init", {});
    const cost = (name: string, input: Record<string, unknown>) =>
      engine.catalog.get(name)!.cost!(input, { cwd: game, home, signal: new AbortController().signal, progress: () => {} });
    expect(await cost("legacy_generate_image", { prompt: "a ship" })).toEqual({ model: "Codex Image", free: true, note: "No extra cost: it runs on your own agent sign-in." });
    expect(await cost("legacy_generate_image", { prompt: "a ship", imageModel: { provider: "ohmygame", id: "flux" } })).toMatchObject({ model: "Flux · Free", free: true });
    expect(await cost("legacy_generate_audio", { prompt: "a jump" })).toEqual({
      model: "Sound Effects (elevenlabs)",
      free: false,
      note: "Your elevenlabs account pays for it; OhMyGame doesn't know the price.",
    });
    // A model the old app doesn't know is still named; nothing is said to be free.
    expect(await cost("legacy_generate_image", { prompt: "a ship", imageModel: { provider: "acme", id: "x" } })).toMatchObject({ model: "x (acme)", free: false });
    expect(engine.catalog.get("legacy_web_fetch")!.cost).toBeUndefined();
    // Next has its own asset sources.
    expect(engine.catalog.get("legacy_asset_search")).toBeUndefined();
  });

  test("--save-as copies a generation into the project, keeping its extension", async () => {
    await commands();
    await client().run("project_init", {});
    const image = engine.catalog.get("legacy_generate_image")!.descriptor;
    expect((image.input as { properties: Record<string, unknown> }).properties.saveAs).toBeTruthy();
    mkdirSync(path.join(game, "src"));
    const result = await client(path.join(game, "src")).run("legacy_generate_image", { prompt: "a cat", saveAs: "../sprites/cat.jpg" });
    expect(result.text).toContain("Copied to ../sprites/cat.png (the file is .png, not .jpg).");
    expect(readFileSync(path.join(game, "sprites/cat.png"))).toEqual(readFileSync(path.join(game, "assets/image.png")));
    expect(result.files).toEqual([path.join(game, "sprites/cat.png")]);
    expect(calls().some((line) => line.includes("saveAs"))).toBe(false);
    await expect(client().run("legacy_generate_image", { prompt: "a cat", saveAs: "../elsewhere.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });

  test("--transparent asks for magenta and takes it off on this computer", async () => {
    await commands();
    await client().run("project_init", {});
    const result = await client().run("legacy_generate_image", { prompt: "a ship.", transparent: true, saveAs: "sprites/ship.webp" });
    expect(calls().find((line) => line.startsWith("generate_image"))).toContain("a ship. Draw it on a plain, flat, solid magenta (#FF00FF) background");
    expect(result.text).toContain("Removed the #ff00ff background (75% of the picture): sprites/ship.png, 32×32, saved as PNG.");
    const picture = await readPicture(path.join(game, "sprites/ship.png"));
    expect(picture.data[3]).toBe(0);
    expect([...picture.data.subarray((16 * 32 + 16) * 4, (16 * 32 + 16) * 4 + 4)]).toEqual([30, 60, 220, 255]);
    // Without --save-as, the cutout goes next to the original.
    const beside = await client().run("legacy_generate_image", { prompt: "a rock", transparent: true });
    expect(beside.files).toEqual([path.join(game, "assets/image-cutout.png")]);
  });

  test("project commands need a project, which init makes and the app learns of when first needed", async () => {
    await commands();
    await expect(client().run("legacy_generate_image", { prompt: "a cat" })).rejects.toMatchObject({ body: { code: "conflict", next: "omg init" } });
    expect((await client().run("project_init", {})).text).toBe("Made 我的游戏 a project.");
    expect((await client().run("project_init", {})).text).toBe(`${game} is already a project.`);
    expect(calls().some((line) => line.startsWith("POST /projects"))).toBe(false);
    const result = await client().run("legacy_generate_image", { prompt: "a cat", aspectRatio: "16:9" });
    expect(result).toMatchObject({ text: "Generated image saved to assets/image.png in 我的游戏", data: { files: ["assets/image.png"] } });
    expect(calls().filter((line) => line.startsWith("POST /projects"))).toEqual([`POST /projects ${game}`]);
    // A folder inside the project counts too.
    mkdirSync(path.join(game, "src"));
    expect((await client(path.join(game, "src")).run("legacy_generate_image", { prompt: "a dog" })).text).toContain("我的游戏");
  });

  test("input is checked against the old tool's schema before it is sent", async () => {
    await commands();
    await expect(client().run("legacy_generate_image", { prompt: "x", aspectRatio: "4:3" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });

  test("tools the project can't use say why, in Next's words", async () => {
    expect(await commands()).not.toContain("game use");
    await client().run("project_init", {});
    await expect(client().run("legacy_web_fetch", { url: "https://example.com" })).rejects.toMatchObject({
      body: { code: "unavailable", message: "omg web fetch can't be used in this project. Turn on web access in OhMyGame." },
    });
  });

  test("tool errors keep their message", async () => {
    await commands();
    await client().run("project_init", {});
    await expect(client().run("legacy_generate_image", { prompt: "fail" })).rejects.toThrow("The provider refused the prompt");
  });

  test("an old job is followed to its result", async () => {
    await commands();
    await client().run("project_init", {});
    const result = await client().run("legacy_generate_image", { prompt: "slow800" }, { wait: 50 });
    expect(result.text).toBe("Saved assets/slow.png in 我的游戏");
    expect(calls().some((line) => line.startsWith("wait_job"))).toBe(true);
  });

  test("cancelling a Next job cancels the old one", async () => {
    await commands();
    await client().run("project_init", {});
    const started = await client().call("legacy_generate_image", { prompt: "slow20000" }, { wait: 100 });
    if (!("job" in started)) throw new Error("expected a job");
    await client().cancel(started.job.id);
    for (let attempt = 0; attempt < 100 && !calls().some((line) => line.startsWith("cancel_job")); attempt++) await delay(100);
    expect(calls().some((line) => line.startsWith("cancel_job"))).toBe(true);
  }, 20_000);

  test("legacy stop stops the daemon and the next call starts it again", async () => {
    await commands();
    const first = daemonPid();
    expect((await client().run("legacy_stop", {})).text).toBe("Stopped the OhMyGame daemon.");
    expect(alive(first)).toBe(false);
    await client().run("legacy_list_projects", {});
    expect(calls().filter((line) => line.startsWith("started ")).length).toBe(2);
  });

  test("stopping the engine stops the daemon", async () => {
    await commands();
    const pid = daemonPid();
    await engine.close();
    expect(alive(pid)).toBe(false);
  });

  test("a checkout that isn't there fails the command, not the engine", async () => {
    await engine.close();
    engine = await startEngine({ home, modules: [legacyModule({ command: { command: [process.execPath, fake], cwd: path.join(home, "missing") } })] });
    let legacy = (await client().run("legacy_status", {})).data as { running: boolean; lastError?: string };
    for (let tries = 0; !legacy.lastError && tries < 40; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      legacy = (await client().run("legacy_status", {})).data as typeof legacy;
    }
    expect(legacy).toMatchObject({ running: false, lastError: expect.stringContaining("Could not start the OhMyGame daemon") });
    expect((await client().run("status", {})).text).toContain("Engine ");
  });

  test("without a checkout, legacy commands say how to set one up", async () => {
    await engine.close();
    const bare = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-legacy-bare-")));
    try {
      engine = await startEngine({ home: bare, modules: [legacyModule()] });
      expect((await client(bare).run("legacy_status", {})).text).toContain("not set up; run `omg config set legacy.root");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("importing the app's settings", () => {
  test("copies settings, leaves the work and the app's lock, and never writes the source", async () => {
    const app = path.join(home, "app");
    const files: Record<string, string> = {
      "data/plugin-configuration.json": "{}",
      "data/plugin-credentials.key": "k",
      "data/plugin-store/grants.json": "[]",
      "data/.doubao-settings-committed-v1.json": "{}",
      "data/projects/p1/game.js": "x",
      "data/library/a.png": "x",
      "data/.ohmygame-owner-v1.sqlite": "lock",
      "data/external-mcp/endpoint.json": "{}",
      "pi-agent/auth.json": "{}",
      "pi-agent/npm/big": "x",
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
      writeFileSync(path.join(app, file), text);
    }
    const before = snapshot(app);
    const result = await client().run("dev_import_settings", { from: app });
    expect(snapshot(app)).toEqual(before);
    const legacy = path.join(home, "legacy");
    for (const file of ["plugin-configuration.json", "plugin-credentials.key", "plugin-store/grants.json", ".doubao-settings-committed-v1.json", "pi-agent/auth.json"])
      expect(existsSync(path.join(legacy, file)), file).toBe(true);
    for (const file of ["projects", "library", ".ohmygame-owner-v1.sqlite", "pi-agent/npm"]) expect(existsSync(path.join(legacy, file)), file).toBe(false);
    // The bridge's own MCP endpoint is not overwritten by the app's.
    const endpoint = path.join(legacy, "external-mcp/endpoint.json");
    expect(existsSync(endpoint) ? readFileSync(endpoint, "utf8") : "absent").not.toBe("{}");
    expect(result.text).toContain("Left out: .ohmygame-owner-v1.sqlite, external-mcp, library, projects");
  });

  test("omg import copies the app's own projects out, lists the others where they are, brings their chats, and only takes what is new", async () => {
    const app = path.join(home, "app");
    const mine = path.join(home, "my-games", "Dungeon");
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"];
    const files: Record<string, string> = {
      "data/plugin-configuration.json": "{}",
      [`data/projects/${ids[0]}/project.json`]: JSON.stringify({ version: 2, id: ids[0], type: "web-game", updatedAt: "2026-12-01T00:00:00Z" }),
      [`data/projects/${ids[0]}/workspace/index.html`]: "<title>Space</title>",
      [`data/projects/${ids[0]}/workspace/.ohmygame/settings.json`]: JSON.stringify({ version: 1, name: "Space: Rocks" }),
      [`data/projects/${ids[0]}/workspace/node_modules/lib/index.js`]: "x",
      [`data/projects/${ids[1]}/project.json`]: JSON.stringify({ version: 2, id: ids[1], type: "general", updatedAt: "2026-12-01T00:00:00Z", workspacePath: mine }),
      [`data/projects/${ids[2]}/project.json`]: JSON.stringify({ version: 2, id: ids[2], type: "plugin", updatedAt: "2026-12-01T00:00:00Z", workspacePath: path.join(home, "draft") }),
      ["data/projects/55555555-5555-4555-8555-555555555555/project.json"]: JSON.stringify({ version: 2, id: "55555555-5555-4555-8555-555555555555", type: "web-game", updatedAt: "2026-12-01T00:00:00Z" }),
      ["data/projects/55555555-5555-4555-8555-555555555555/workspace/.ohmygame/settings.json"]: JSON.stringify({ version: 1, name: "Nothing yet" }),
      [`data/projects/${ids[3]}/project.json`]: JSON.stringify({ version: 2, id: ids[3], type: "general", updatedAt: "2026-12-01T00:00:00Z", workspacePath: path.join(home, "gone") }),
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
      writeFileSync(path.join(app, file), text);
    }
    mkdirSync(mine, { recursive: true });
    writeFileSync(path.join(mine, "index.html"), "x");
    // Their chats, as the app keeps them: in its own folder, for the project in your folder too.
    writePiChats(path.join(app, "data/projects", ids[0]!));
    writeClaudeChat(path.join(app, "data/projects", ids[1]!));
    const into = path.join(home, "Games");
    const before = snapshot(app);

    // Without --into, where Settings › General puts new projects.
    await client().run("config_set", { key: "projects.folder", value: into });
    const preview = await client().run("app_import", { from: app }).catch((cause: unknown) => cause as ConfirmRequired);
    expect(preview).toBeInstanceOf(ConfirmRequired);
    const text = (preview as ConfirmRequired).confirm.text;
    expect(text).toContain(`Copy 1 project the app kept in its own folder into ${into}`);
    expect(text).toContain("Space: Rocks → Space Rocks (2 chats)");
    expect(text).toContain(`Dungeon  ${mine} (adds ohmygame.json, as the app would), 1 chat`);
    expect(text).toContain("The app's chats come as chats in each project");
    expect(text).toContain(`gone: its folder is gone (${path.join(home, "gone")})`);
    expect(text).toContain("draft: a plugin draft, not a game");
    expect(text).toContain("Nothing yet: it has no files yet");
    expect(existsSync(into)).toBe(false);

    const done = await client().run("app_import", { from: app, into }, { yes: true });
    expect(done.text).toContain("Brought over 2 projects: Space Rocks, Dungeon, and 3 chats.");
    expect(snapshot(app)).toEqual(before);
    const copy = path.join(into, "Space Rocks");
    expect(readFileSync(path.join(copy, "index.html"), "utf8")).toBe("<title>Space</title>");
    expect(existsSync(path.join(copy, "node_modules"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(copy, "ohmygame.json"), "utf8"))).toEqual({ type: "general" });
    expect(JSON.parse(readFileSync(path.join(mine, "ohmygame.json"), "utf8"))).toEqual({ type: "general" });
    const listed = (await client().run("project_list", {})).data as { projects: { root: string }[] };
    expect(listed.projects.map((project) => project.root).sort()).toEqual([copy, mine].sort());
    expect(existsSync(path.join(home, "legacy", "plugin-configuration.json"))).toBe(true);

    // The chats: the branch the app showed, what the person typed, pictures as files, steps, answers and usage.
    const body = (items: ChatItem[]) => items.map(({ id: _id, at: _at, ...item }) => item);
    const [rocks, hello] = listChats(copy);
    expect(listChats(copy)).toHaveLength(2);
    expect(rocks!.meta).toMatchObject({ agent: "pi", title: "Rocks and stars", createdAt: "2026-11-01T10:00:00.000Z" });
    expect(rocks!.meta.archived).toBeUndefined();
    const picture = path.join(".ohmygame/chats", rocks!.meta.id, "files", "picture-1.png");
    expect(readFileSync(path.join(copy, picture)).toString("base64")).toBe(PICTURE_PNG);
    expect(body(rocks!.items)).toEqual([
      { kind: "note", text: "Brought over from the OhMyGame app." },
      { kind: "user", text: "make rocks", images: [picture] },
      { kind: "agent", text: "Making rocks." },
      { kind: "tool", title: "bash", detail: "npm test", status: "failed", step: { action: "command", target: "npm test" } },
      { kind: "agent", text: "Rocks are in." },
      { kind: "usage", usage: { input: 150, output: 30, cacheRead: 30, cacheWrite: 0 } },
      { kind: "user", text: "add stars" },
      { kind: "agent", text: "Stars added." },
      { kind: "usage", usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 } },
    ]);
    expect(rocks!.meta.handoff).toContain("This chat was brought over from the OhMyGame app");
    expect(rocks!.meta.handoff).toContain("Person: make rocks\n\nYou: Making rocks.\n\nYou: Rocks are in.\n\nPerson: add stars\n\nYou: Stars added.");
    expect(rocks!.meta.session).toBeUndefined();
    // OpenCode, which Next doesn't run, carries on with Pi; a version 1 file has no ids and is read in order.
    expect(hello!.meta).toMatchObject({ agent: "pi", title: "hello there" });
    expect(body(hello!.items)).toEqual([
      { kind: "note", text: "Brought over from the OhMyGame app, where it was with opencode; Pi carries on." },
      { kind: "user", text: "hello there" },
      { kind: "agent", text: "Hi from OpenCode." },
    ]);
    const [door] = listChats(mine);
    expect(door!.meta).toMatchObject({ agent: "claude", title: "fix the door" });
    expect(door!.meta.archived).toBeTruthy();
    expect(body(door!.items).slice(1)).toEqual([
      { kind: "user", text: "fix the door" },
      { kind: "confirm", title: "Run npm test", detail: "npm test", always: false, answer: "yes" },
      { kind: "questions", questions: [{ id: "q1", question: "Which door?", options: [{ label: "Red" }, { label: "Blue" }], other: false }], answers: { q1: ["Red"] } },
      { kind: "agent", text: "Fixed the red door." },
      { kind: "usage", usage: { input: 50, output: 5, cacheRead: 10, cacheWrite: 0 } },
    ]);

    const again = await client().run("app_import", { from: app, into }, { yes: true });
    expect(again.text).toContain("Brought over 0 projects.");
    expect(again.text).toContain(`Space: Rocks (imported before, as ${copy})`);
    expect(listChats(copy)).toHaveLength(2);

    // A chat started in the app since comes into the project imported before; the others don't come twice.
    writeClaudeChat(path.join(app, "data/projects", ids[1]!), "claude-window", "fix the window");
    const withNewer = snapshot(app);
    const newer = await client().run("app_import", { from: app, into }).catch((cause: unknown) => cause as ConfirmRequired);
    expect((newer as ConfirmRequired).confirm.text).toContain(`Bring newer chats into 1 project imported before:\n  Dungeon  ${mine}, 1 chat`);
    expect((await client().run("app_import", { from: app, into }, { yes: true })).text).toContain("Brought over 0 projects, and 1 chat.");
    expect(listChats(mine).map((chat) => chat.meta.title).sort()).toEqual(["fix the door", "fix the window"]);
    expect(snapshot(app)).toEqual(withNewer);
  });

  test("a missing app folder says how to point at it", async () => {
    await expect(client().run("dev_import_settings", { from: path.join(home, "nowhere") })).rejects.toMatchObject({ body: { code: "not_found" } });
  });
});

function snapshot(folder: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      out[path.relative(folder, file)] = `${statSync(file).mtimeMs}:${readFileSync(file, "utf8")}`;
    }
  return out;
}
