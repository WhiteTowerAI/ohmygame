// The legacy bridge against a fake old daemon (test/fixtures/fake-legacy.ts).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import { legacyModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import type { Catalog } from "../packages/protocol/src/index.ts";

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
  engine = await startEngine({ home, modules: [legacyModule({ command: { command: [process.execPath, fake], cwd: home } })] });
});

afterEach(async () => {
  await engine.close();
});

describe("legacy bridge", () => {
  test("the first run starts the daemon and its tools become commands", async () => {
    const list = await commands();
    expect(list).toEqual(expect.arrayContaining(["gen image", "projects", "legacy mystery-tool", "init", "legacy status"]));
    // Job tools are Next's own, and the folder picks the project.
    expect(list).not.toContain("legacy wait-job");
    const image = engine.catalog.get("legacy_generate_image")!.descriptor;
    expect(image).toMatchObject({ risk: "paid", scope: "project", positional: ["prompt"] });
    // Old tool names in descriptions become the commands Next users know.
    expect(engine.catalog.get("legacy_mystery_tool")!.descriptor.description).toBe("Something new in the old app. Works like `omg gen image`.");
  });

  test("project commands need a project, which init makes", async () => {
    await commands();
    await expect(client().run("legacy_generate_image", { prompt: "a cat" })).rejects.toMatchObject({ body: { code: "conflict", next: "omg init" } });
    expect((await client().run("project_init", {})).text).toBe("Made 我的游戏 a web-game project.");
    expect((await client().run("project_init", {})).text).toBe("我的游戏 is already a project.");
    const result = await client().run("legacy_generate_image", { prompt: "a cat", aspectRatio: "16:9" });
    expect(result).toMatchObject({ text: "Saved assets/image.png in 我的游戏", data: { files: ["assets/image.png"] } });
    // A folder inside the project counts too.
    mkdirSync(path.join(game, "src"));
    expect((await client(path.join(game, "src")).run("legacy_generate_image", { prompt: "a dog" })).text).toContain("我的游戏");
  });

  test("input is checked against the old tool's schema before it is sent", async () => {
    await commands();
    await expect(client().run("legacy_generate_image", { prompt: "x", aspectRatio: "4:3" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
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

  test("without a checkout, legacy commands say how to set one up", async () => {
    await engine.close();
    const bare = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-legacy-bare-")));
    engine = await startEngine({ home: bare, modules: [legacyModule()] });
    await expect(client(bare).run("project_init", {})).rejects.toSatisfy(
      (error: unknown) => error instanceof EngineCallError && error.body.code === "unavailable" && !!error.body.next?.startsWith("omg config set legacy.root"),
    );
  });
});
