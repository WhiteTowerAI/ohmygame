// `omg update`: comparing versions, checking and swapping in a downloaded package, and the entry on an installed engine.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { startEngine } from "../packages/engine/src/index.ts";
import { applyUpdate, bySetup, findStaged, installStaged, newer, newest, packageName, setupName, setupUpdateArgs, stageUpdate } from "../packages/engine/src/update/module.ts";
import { TAR } from "../packages/engine/src/core/process.ts";

let temp: string;
let root: string;
let release: string;

const omg = `omg${process.platform === "win32" ? ".exe" : ""}`;

/** A package folder as `bun run package` lays it out, with a bin/omg that says which it is (on Windows, holds it). */
function layout(folder: string, version: string) {
  mkdirSync(path.join(folder, "bin"), { recursive: true });
  mkdirSync(path.join(folder, "lib", "omg"), { recursive: true });
  writeFileSync(path.join(folder, "bin", omg), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  writeFileSync(path.join(folder, "lib", "omg", "VERSION"), `${version}\n`);
}

/** Publishes `version` to the release folder: archive, .sha256 and .version. */
function publish(version: string, damage = false) {
  const staging = path.join(temp, "staging");
  rmSync(staging, { recursive: true, force: true, maxRetries: 20 });
  layout(path.join(staging, packageName()), version);
  const archive = path.join(release, `${packageName()}.tar.gz`);
  execFileSync(TAR, ["-czf", archive, "-C", staging, packageName()], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(`${archive}.sha256`, `${damage ? "0".repeat(64) : sha}  ${packageName()}.tar.gz\n`);
  writeFileSync(path.join(release, `${packageName()}.version`), `${version}\n`);
}

beforeEach(() => {
  temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-update-")));
  root = path.join(temp, "install", "omg");
  release = path.join(temp, "release");
  mkdirSync(release);
  layout(root, "0.1.0");
});

afterEach(() => rmSync(temp, { recursive: true, force: true, maxRetries: 20 }));

test("versions compare by their numbers, and a pre-release comes before its release", () => {
  expect(newer("0.2.0", "0.1.9")).toBe(true);
  expect(newer("0.10.0", "0.9.0")).toBe(true);
  expect(newer("0.1.0", "0.1.0")).toBe(false);
  expect(newer("0.1.0", "0.1.0-next")).toBe(true);
  expect(newer("0.1.0-next", "0.1.0")).toBe(false);
  expect(newer("v1.0.0", "0.9.9")).toBe(true);
  expect(newer("0.0.0-beta.10", "0.0.0-beta.6")).toBe(true);
  expect(newer("0.0.0-beta.6", "0.0.0-beta.5.14")).toBe(true);
  expect(newer("0.0.0-beta.6.1", "0.0.0-beta.6")).toBe(true);
  expect(newer("0.0.0-beta.1", "0.0.0-alpha.9")).toBe(true);
  expect(newer("0.0.0-beta", "0.0.0-beta.1")).toBe(false);
});

describe("applying an update", () => {
  test("swaps the checked package into the install's place and leaves nothing beside it", async () => {
    publish("0.2.0");
    expect(await applyUpdate(root, release)).toBe("0.2.0");
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.2.0\n");
    if (process.platform === "win32") expect(readFileSync(path.join(root, "bin", omg), "utf8")).toContain("0.2.0");
    else expect(execFileSync(path.join(root, "bin", omg), { encoding: "utf8" })).toBe("0.2.0\n");
    expect(readdirSync(path.dirname(root))).toEqual(["omg"]);
  });

  test("a program running from the install doesn't stop it, and what it kept goes with the next update", async () => {
    // The engine's own Node, running from the install as it does (Windows won't rename its folder meanwhile).
    const node = path.join(root, "lib", "omg", path.basename(process.execPath));
    copyFileSync(process.execPath, node);
    const running = spawn(node, ["-e", "setInterval(() => {}, 1000)"], { cwd: temp, stdio: "ignore" });
    await new Promise((resolve) => running.once("spawn", resolve));
    const exited = new Promise((resolve) => running.once("exit", resolve));
    try {
      publish("0.2.0");
      expect(await applyUpdate(root, release)).toBe("0.2.0");
      expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.2.0\n");
      expect(existsSync(node)).toBe(false);
    } finally {
      running.kill();
      await exited;
    }
    publish("0.3.0");
    expect(await applyUpdate(root, release)).toBe("0.3.0");
    expect(readdirSync(path.dirname(root))).toEqual(["omg"]);
  });

  test("a damaged download changes nothing", async () => {
    publish("0.2.0", true);
    await expect(applyUpdate(root, release)).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("SHA-256 doesn't match") });
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");
    expect(readdirSync(path.dirname(root))).toEqual(["omg"]);
  });

  test("downloads over http from this computer or the local network, refuses http elsewhere, and takes the first place that answers", async () => {
    publish("0.3.0");
    const server: Server = createServer((request, response) => {
      const file = path.join(release, path.basename(request.url ?? ""));
      if (!existsSync(file)) return void response.writeHead(404).end();
      const bytes = readFileSync(file);
      response.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      expect(await newest(["http://127.0.0.1:1/", url])).toEqual({ version: "0.3.0", source: url });
      // How much has come, as it comes.
      const fractions: number[] = [];
      const staged = await stageUpdate(root, url, undefined, (fraction) => fractions.push(fraction));
      expect(fractions.at(-1)).toBe(1);
      expect(await installStaged(root, staged)).toBe("0.3.0");
    } finally {
      server.close();
    }
    await expect(applyUpdate(root, "http://downloads.example.test")).rejects.toMatchObject({ message: "Updates download over HTTPS, not http://downloads.example.test." });
    await expect(newest(["http://downloads.example.test"])).rejects.toMatchObject({ message: "Updates download over HTTPS, not http://downloads.example.test." });
  });

  test("Windows NSIS update arguments keep /D= last and unquoted and toggle post-update restart", () => {
    expect(setupName("0.2.0")).toBe("OhMyGame-0.2.0-win-x64-setup.exe");
    const withRestart = setupUpdateArgs("C:\\Users\\demo\\AppData\\Local\\OhMyGame", { afterPid: 4242, restart: true });
    expect(withRestart).toEqual([
      "/S",
      "/UPDATE",
      "/NS",
      "/AFTER=4242",
      "/OMG_RESTART",
      "/D=C:\\Users\\demo\\AppData\\Local\\OhMyGame",
    ]);
    // NSIS GetOptions prefix-matches Tauri's built-in /R flag; never emit a /R* flag.
    expect(withRestart.some((arg) => arg.toUpperCase().startsWith("/R"))).toBe(false);
    expect(setupUpdateArgs("C:\\Users\\demo\\AppData\\Local\\OhMyGame", { afterPid: 4242, restart: false })).toEqual([
      "/S",
      "/UPDATE",
      "/NS",
      "/AFTER=4242",
      "/D=C:\\Users\\demo\\AppData\\Local\\OhMyGame",
    ]);
  });

  test.runIf(process.platform === "win32")("an install Windows' NSIS installer made downloads and verifies the setup .exe beside the install", async () => {
    writeFileSync(path.join(root, "uninstall.exe"), "");
    expect(bySetup(root)).toBe(true);
    const offer = (bytes: string, damage = false) => {
      publish("0.2.0");
      writeFileSync(path.join(release, setupName("0.2.0")), bytes);
      const sha = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(path.join(release, `${setupName("0.2.0")}.sha256`), `${damage ? "0".repeat(64) : sha}  ${setupName("0.2.0")}\n`);
    };
    offer("the installer", true);
    await expect(stageUpdate(root, release)).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("SHA-256 doesn't match") });
    offer("the installer");
    const staged = await stageUpdate(root, release);
    expect(staged.version).toBe("0.2.0");
    expect(path.dirname(staged.folder)).toBe(path.dirname(root));
    expect(readFileSync(path.join(staged.folder, "setup.exe"), "utf8")).toBe("the installer");
    expect(findStaged(root)).toEqual(staged);
    // Nothing in the install changed yet, and staging stayed beside `root` rather than in global temp.
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");
    // Once the updated version starts, the already-applied staged folder is cleaned up automatically.
    writeFileSync(path.join(root, "lib", "omg", "VERSION"), "0.2.0\n");
    process.env.OMG_NO_UPDATE_CHECK = "1";
    const engine = await startEngine({ home: path.join(temp, "home-setup"), installRoot: root });
    try {
      for (let i = 0; i < 40 && existsSync(staged.folder); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(existsSync(staged.folder)).toBe(false);
    } finally {
      await engine.close();
      delete process.env.OMG_NO_UPDATE_CHECK;
    }
  });
});

describe("omg update", () => {
  const previous = process.env.OMG_DOWNLOAD_URL;
  afterEach(() => {
    if (previous === undefined) delete process.env.OMG_DOWNLOAD_URL;
    else process.env.OMG_DOWNLOAD_URL = previous;
  });

  test("--check says what there is; --download keeps it beside the install; updating waits for running work, puts it in place and starts again; a source engine only reports", async () => {
    process.env.OMG_DOWNLOAD_URL = release;
    publish("0.1.0");
    let engine = await startEngine({ home: path.join(temp, "home"), installRoot: root, testEntries: true });
    let client = new EngineClient({ url: engine.url, token: engine.token });
    expect((await client.run("update", { check: true })).text).toBe("omg 0.1.0 is the newest version.");
    publish("0.2.0");
    expect((await client.run("update", { check: true })).text).toBe("omg 0.2.0 is available (this is 0.1.0). `omg update` installs it.");
    expect((await client.run("status", {})).text).toContain("omg 0.2.0 is available: omg update");
    // Downloaded while work goes on: the install doesn't change yet.
    expect((await client.run("update", { download: true })).text).toBe("Downloaded omg 0.2.0. `omg update` puts it in place and starts the engine again.");
    expect((await client.run("status", {})).data).toMatchObject({ updateAvailable: "0.2.0", updateDownloaded: "0.2.0" });
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");
    expect(readdirSync(path.dirname(root)).filter((entry) => entry !== "omg")).toHaveLength(1);
    // An engine that starts again (it stopped when idle) still has it.
    await engine.close();
    engine = await startEngine({ home: path.join(temp, "home"), installRoot: root, testEntries: true });
    client = new EngineClient({ url: engine.url, token: engine.token });
    expect((await client.run("status", {})).data).toMatchObject({ updateDownloaded: "0.2.0" });
    const seen: unknown[] = [];
    void (async () => {
      for await (const event of client.events()) if (event.type === "update.changed") seen.push(event.data);
    })().catch(() => {});
    // Put in place once the running generation has finished, from the download even with its source gone; one at a
    // time; and the engine stops to start again from the new package, taking no new work meanwhile.
    process.env.OMG_DOWNLOAD_URL = path.join(temp, "gone");
    const slow = await client.call("test_slow", { ms: 1500 }, { wait: 0, yes: true });
    const started = Date.now();
    const updating = client.run("update", {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(client.run("update", {})).rejects.toMatchObject({ body: { code: "conflict", message: "OhMyGame is already being updated." } });
    expect((await updating).text).toBe("Updated omg 0.1.0 → 0.2.0. The engine starts again with it.");
    await expect(client.run("status", {})).rejects.toMatchObject({ body: { code: "unavailable", message: "OhMyGame is updating to 0.2.0 and starts again in a moment." } });
    expect(seen).toContainEqual({});
    expect(Date.now() - started).toBeGreaterThan(1000);
    expect(await client.job((slow as { job: { id: string } }).job.id)).toMatchObject({ result: { text: "Done after 1500 ms" } });
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.2.0\n");
    expect(readdirSync(path.dirname(root))).toEqual(["omg"]);
    await engine.closed;
    expect(engine.relaunch).toBe(path.join(root, "bin", omg));

    // update.auto = on stages a new release in the background and installs it on clean exit.
    process.env.OMG_DOWNLOAD_URL = release;
    publish("0.3.0");
    engine = await startEngine({ home: path.join(temp, "home"), installRoot: root, testEntries: true });
    client = new EngineClient({ url: engine.url, token: engine.token });
    await client.run("config_set", { key: "update.auto", value: "on" }, { yes: true });
    await client.run("update", { check: true });
    for (let tries = 0; tries < 60; tries++) {
      const status = (await client.run("status", {})).data as { updateDownloaded?: string };
      if (status.updateDownloaded === "0.3.0") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect((await client.run("status", {})).data).toMatchObject({ updateDownloaded: "0.3.0" });
    await engine.close();
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.3.0\n");

    process.env.OMG_DOWNLOAD_URL = release;
    const source = await startEngine({ home: path.join(temp, "home"), installRoot: undefined });
    publish("9.0.0");
    await expect(new EngineClient({ url: source.url, token: source.token }).run("update", {})).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("runs from the source repository") } });
    await source.close();
  });
});
