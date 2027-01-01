// `omg update`: comparing versions, checking and swapping in a downloaded package, and the entry on an installed engine.
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { startEngine } from "../packages/engine/src/index.ts";
import { verifyMinisignFile } from "../packages/engine/src/update/minisign.ts";
import { Config } from "../packages/engine/src/core/config.ts";
import { applyUpdate, bySetup, describeUpdateFsError, findStaged, installStaged, isMacApp, macAppUpdateProblem, macPlatformKey, newer, newest, packageName, setupName, setupUpdateArgs, stageUpdate, updateEntries } from "../packages/engine/src/update/module.ts";
import {
  buildReleaseNotesBundle,
  parseChangelog,
  queryReleaseNotes,
  renderGithubReleaseBody,
  serializeReleaseNotesBundle,
} from "../packages/engine/src/update/changelog-format.ts";
import { createTerminalLineStream, redactSecrets, sanitizeTerminalText, sliceHead, sliceTail } from "../packages/engine/src/core/redact.ts";
import { diagnosticTail } from "../packages/engine/src/chat/driver.ts";
import { mergeReleaseNotesBundles, releaseNotesEntry } from "../packages/engine/src/update/notes.ts";
import { buildRepoReleaseNotes } from "../scripts/release-notes.ts";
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

  test("validates version before setupName and accepts uppercase SHA-256 digests", async () => {
    expect(() => setupName("../evil")).toThrow("invalid version");
    expect(() => setupName("<html>error</html>")).toThrow("invalid version");
    expect(() => setupName("")).toThrow("invalid version");

    publish("0.2.0");
    const shaFile = path.join(release, `${packageName()}.tar.gz.sha256`);
    writeFileSync(shaFile, readFileSync(shaFile, "utf8").toUpperCase());
    expect(await applyUpdate(root, release)).toBe("0.2.0");
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.2.0\n");
  });

  test("times out hung sources and fails over archive downloads with consistent per-source pairing", async () => {
    publish("0.2.0");
    // Source 1 serves a newer .version (0.3.0) but stalls/502s on the archive; Source 2 serves complete 0.2.0.
    const broken: Server = createServer((request, response) => {
      if (request.url?.endsWith(".version")) return void response.writeHead(200).end("0.3.0\n");
      // Hang on archive download to exercise timeout failover.
    });
    const fallback: Server = createServer((request, response) => {
      const file = path.join(release, path.basename(request.url ?? ""));
      if (!existsSync(file)) return void response.writeHead(404).end();
      const bytes = readFileSync(file);
      response.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await Promise.all([
      new Promise<void>((resolve) => broken.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => fallback.listen(0, "127.0.0.1", resolve)),
    ]);
    try {
      const brokenUrl = `http://127.0.0.1:${(broken.address() as AddressInfo).port}`;
      const fallbackUrl = `http://127.0.0.1:${(fallback.address() as AddressInfo).port}`;
      const staged = await stageUpdate(root, [brokenUrl, fallbackUrl], undefined, undefined, { timeoutMs: 250 });
      expect(staged.version).toBe("0.2.0");
      expect(staged.source).toBe(fallbackUrl);
      // A later failed stage preserves the already-staged update on disk instead of wiping it.
      await expect(stageUpdate(root, brokenUrl, undefined, undefined, { timeoutMs: 250 })).rejects.toThrow();
      expect(findStaged(root)).toEqual(staged);
      expect(await installStaged(root, staged)).toBe("0.2.0");
    } finally {
      broken.closeAllConnections();
      broken.close();
      fallback.closeAllConnections();
      fallback.close();
    }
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
      const fractions: (number | undefined)[] = [];
      const staged = await stageUpdate(root, url, undefined, (fraction) => fractions.push(fraction));
      expect(fractions.at(-1)).toBe(1);
      expect(await installStaged(root, staged)).toBe("0.3.0");
    } finally {
      server.close();
    }
    await expect(applyUpdate(root, "http://downloads.example.test")).rejects.toMatchObject({ message: "Updates download over HTTPS, not http://downloads.example.test." });
    await expect(newest(["http://downloads.example.test"])).rejects.toMatchObject({ message: "Updates download over HTTPS, not http://downloads.example.test." });
    // Strict IPv4 validation in nearby(): attacker domains starting with RFC1918 prefixes must NOT bypass HTTPS.
    await expect(newest(["http://10.evil.com"])).rejects.toMatchObject({ message: "Updates download over HTTPS, not http://10.evil.com." });
    await expect(newest(["http://192.168.evil.com"])).rejects.toMatchObject({ message: "Updates download over HTTPS, not http://192.168.evil.com." });
    await expect(newest(["http://127.attacker.example"])).rejects.toMatchObject({ message: "Updates download over HTTPS, not http://127.attacker.example." });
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

  test("Windows NSIS hooks stay under NSIS's 1024-char string limit, retry RMDir /r, and verify ExecToStack exit codes", () => {
    const hooks = readFileSync(path.resolve(import.meta.dirname, "../apps/desktop/nsis/hooks.nsh"), "utf8");
    const lines = hooks.split(/\r?\n/);
    const commands: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const match = /^\s*nsExec::(\w+)\s+(['"`])([\s\S]*)\2\s*$/.exec(line);
      if (!match) continue;
      // Expand NSIS $$ escapes and typical runtime paths to check against default NSIS_MAX_STRLEN (1024 incl. NUL).
      const expanded = match[3]!
        .replace(/\$\$/g, "$")
        .replace(/\$OmgPowerShell/g, "C:\\Windows\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe")
        .replace(/\$INSTDIR|\$\{DIR\}/g, "C:\\Users\\example-user\\AppData\\Local\\OhMyGame");
      expect(expanded.length, line.trim()).toBeLessThan(1024);
      commands.push(expanded);
      // Every PowerShell nsExec call uses ExecToStack and pops both exit code ($0) and output ($1).
      if (/powershell/i.test(expanded)) {
        expect(match[1], line.trim()).toBe("ExecToStack");
        expect(lines[i + 1]?.trim()).toBe("Pop $0");
        expect(lines[i + 2]?.trim()).toBe("Pop $1");
      }
    }
    expect(commands.length).toBeGreaterThanOrEqual(3);
    // RMDir /r only appears inside the OMG_RMDIR_RETRY macro, which retries with Sleep 250 and covers all 3 folders.
    const rmdirLines = lines.filter((line) => /^\s*RMDir\s+\/r\b/i.test(line));
    expect(rmdirLines).toHaveLength(1);
    expect(hooks).toContain("!macro OMG_RMDIR_RETRY DIR");
    expect(hooks).toContain("Sleep 250");
    expect(hooks).toContain('!insertmacro OMG_RMDIR_RETRY "$INSTDIR\\lib\\omg"');
    expect(hooks).toContain('!insertmacro OMG_RMDIR_RETRY "$LOCALAPPDATA\\omg"');
    expect(hooks).toContain('!insertmacro OMG_RMDIR_RETRY "$LOCALAPPDATA\\ohmygame-updater"');
    // Install mutex aborts on acquisition failure, guards PREINSTALL (before stopping, unlinking bin\omg.exe,
    // and clearing lib\omg), releases in POSTINSTALL before PATH/restart, never runs in PREUNINSTALL, and
    // OMG_STOP_RUNNING falls back from `--maintenance` only on Exit::Usage (2).
    const macroBody = (name: string) => {
      const match = new RegExp(`!macro\\s+${name}\\b[\\s\\S]*?\\r?\\n([\\s\\S]*?)!macroend`).exec(hooks);
      expect(match, `missing macro ${name}`).not.toBeNull();
      return match![1]!;
    };
    const acquireMutex = macroBody("OMG_ACQUIRE_INSTALL_MUTEX");
    const stopRunning = macroBody("OMG_STOP_RUNNING");
    const preinstall = macroBody("NSIS_HOOK_PREINSTALL");
    const postinstall = macroBody("NSIS_HOOK_POSTINSTALL");
    const preuninstall = macroBody("NSIS_HOOK_PREUNINSTALL");
    expect(acquireMutex).toContain("Local\\OhMyGameInstall");
    expect(acquireMutex.match(/\bAbort\b/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(preinstall.indexOf("!insertmacro OMG_ACQUIRE_INSTALL_MUTEX")).toBeGreaterThanOrEqual(0);
    expect(preinstall.indexOf("!insertmacro OMG_ACQUIRE_INSTALL_MUTEX")).toBeLessThan(preinstall.indexOf('!insertmacro OMG_STOP_RUNNING "$INSTDIR"'));
    expect(preinstall.indexOf('!insertmacro OMG_STOP_RUNNING "$INSTDIR"')).toBeLessThan(preinstall.indexOf('Delete "$INSTDIR\\bin\\omg.exe"'));
    expect(preinstall.indexOf('Delete "$INSTDIR\\bin\\omg.exe"')).toBeLessThan(preinstall.indexOf('!insertmacro OMG_RMDIR_RETRY "$INSTDIR\\lib\\omg"'));
    expect(postinstall.indexOf("!insertmacro OMG_RELEASE_INSTALL_MUTEX")).toBeGreaterThanOrEqual(0);
    expect(postinstall.indexOf("!insertmacro OMG_RELEASE_INSTALL_MUTEX")).toBeLessThan(postinstall.indexOf('!insertmacro OMG_EDIT_PATH "add"'));
    expect(postinstall.indexOf("!insertmacro OMG_RELEASE_INSTALL_MUTEX")).toBeLessThan(postinstall.indexOf('"/OMG_RESTART"'));
    expect(preuninstall).not.toContain("OMG_ACQUIRE_INSTALL_MUTEX");
    expect(stopRunning).toMatch(/\$\{If\}\s+\$0\s+==\s+"2"\r?\n\s+nsExec::ExecToLog\s+'"\$\{DIR\}\\bin\\omg\.exe" stop --no-start'/);
    expect(stopRunning).not.toMatch(/\$\{If\}\s+\$0\s+!=\s+"0"\r?\n\s+nsExec::ExecToLog\s+'"\$\{DIR\}\\bin\\omg\.exe" stop --no-start'/);
    if (process.platform === "win32") {
      for (const command of commands) {
        const ps = /-Command\s+"([\s\S]*)"$/.exec(command);
        if (!ps) continue;
        // Undo Windows CommandLineToArgvW \" escaping inside double quotes to get the script PowerShell parses.
        const script = ps[1]!.replace(/(\\*)"/g, (_, slashes: string) => "\\".repeat(Math.floor(slashes.length / 2)) + '"');
        const errors = execFileSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "$e = $null; $null = [System.Management.Automation.Language.Parser]::ParseInput($env:OMG_PS_CHECK, [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }"],
          { encoding: "utf8", env: { ...process.env, OMG_PS_CHECK: script } },
        );
        expect(errors.trim()).toBe("");
      }
    }
  });

  test("startup update check retries transient offline errors with short backoff, cancels on stop(), and skips retries on permanent errors", async () => {
    publish("0.2.0");
    let hits = 0;
    const server: Server = createServer((request, response) => {
      hits++;
      if (hits <= 2) return void response.writeHead(503).end("offline");
      const file = path.join(release, path.basename(request.url ?? ""));
      if (!existsSync(file)) return void response.writeHead(404).end();
      const bytes = readFileSync(file);
      response.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const retryHome = path.join(temp, "retry-home");
    const cancelHome = path.join(temp, "cancel-home");
    const permHome = path.join(temp, "perm-home");
    const prevNoCheck = process.env.OMG_NO_UPDATE_CHECK;
    delete process.env.OMG_NO_UPDATE_CHECK;
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const config = new Config(retryHome);
      config.set("update.url", url);
      config.set("update.auto", "off");
      const events: unknown[] = [];
      const updater = updateEntries({
        config,
        root,
        home: retryHome,
        stop: () => {},
        log: () => {},
        others: () => 0,
        relaunch: () => {},
        hold: () => {},
        changed: (event) => events.push(event),
        startupRetryDelaysMs: [40, 60],
      });
      try {
        for (let i = 0; i < 60 && updater.available() !== "0.2.0"; i++) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(hits).toBe(3);
        expect(updater.available()).toBe("0.2.0");
        expect(events).toContainEqual({ available: "0.2.0" });
      } finally {
        updater.stop();
      }

      // Stopping while a retry timer is pending cancels scheduled retries.
      let cancelHits = 0;
      const alwaysDown: Server = createServer((_req, res) => {
        cancelHits++;
        res.writeHead(503).end("down");
      });
      await new Promise<void>((resolve) => alwaysDown.listen(0, "127.0.0.1", resolve));
      try {
        const downUrl = `http://127.0.0.1:${(alwaysDown.address() as AddressInfo).port}`;
        const cancelConfig = new Config(cancelHome);
        cancelConfig.set("update.url", downUrl);
        const cancelling = updateEntries({
          config: cancelConfig,
          root,
          home: cancelHome,
          stop: () => {},
          log: () => {},
          others: () => 0,
          relaunch: () => {},
          hold: () => {},
          changed: () => {},
          startupRetryDelaysMs: [120, 200],
        });
        for (let i = 0; i < 40 && cancelHits === 0; i++) await new Promise((resolve) => setTimeout(resolve, 15));
        cancelling.stop();
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(cancelHits).toBe(1);
      } finally {
        alwaysDown.closeAllConnections();
        alwaysDown.close();
      }

      // Permanent invalid_input errors (e.g. non-HTTPS URL) do not schedule retries.
      const permLogs: string[] = [];
      const permConfig = new Config(permHome);
      permConfig.set("update.url", "http://downloads.example.test");
      const permanent = updateEntries({
        config: permConfig,
        root,
        home: permHome,
        stop: () => {},
        log: (msg) => permLogs.push(msg),
        others: () => 0,
        relaunch: () => {},
        hold: () => {},
        changed: () => {},
        startupRetryDelaysMs: [25, 25],
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 140));
        expect(permLogs).toHaveLength(1);
      } finally {
        permanent.stop();
      }
    } finally {
      if (prevNoCheck !== undefined) process.env.OMG_NO_UPDATE_CHECK = prevNoCheck;
      server.closeAllConnections();
      server.close();
    }
  });

  test("surfaces clear disk-full (ENOSPC) and permission (EACCES/EPERM) errors during update download and install", async () => {
    const enospc = describeUpdateFsError(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }), "/opt/omg", "download");
    expect(enospc).toMatchObject({ code: "failed", reason: "disk_full", retryable: false, message: expect.stringMatching(/Not enough disk space[\s\S]*\/opt\/omg/) });

    const tarNoSpace = describeUpdateFsError(new Error("The download couldn't be unpacked: tar: write error: No space left on device"), "/opt/omg", "download");
    expect(tarNoSpace).toMatchObject({ code: "failed", reason: "disk_full", retryable: false });

    const eacces = describeUpdateFsError(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }), "/opt/omg", "install");
    expect(eacces).toMatchObject({ code: "failed", reason: "permission_denied", retryable: false, message: expect.stringMatching(/Permission denied[\s\S]*\/opt\/omg/) });

    const eperm = describeUpdateFsError(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }), "/opt/omg", "install");
    expect(eperm).toMatchObject({ code: "failed", reason: "permission_denied", retryable: false });

    // Real read-only parent directory fails fast on stageUpdate without falling over to a second source.
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      publish("0.2.0");
      const roParent = path.join(temp, "ro-parent");
      const roRoot = path.join(roParent, "omg");
      layout(roRoot, "0.1.0");
      let fallbackHits = 0;
      const fallback: Server = createServer((_req, res) => {
        fallbackHits++;
        res.writeHead(500).end();
      });
      await new Promise<void>((resolve) => fallback.listen(0, "127.0.0.1", resolve));
      chmodSync(roParent, 0o555);
      try {
        const fallbackUrl = `http://127.0.0.1:${(fallback.address() as AddressInfo).port}`;
        await expect(stageUpdate(roRoot, [release, fallbackUrl])).rejects.toMatchObject({
          code: "failed",
          reason: "permission_denied",
          retryable: false,
          message: expect.stringContaining("Permission denied"),
        });
        expect(fallbackHits).toBe(0);
      } finally {
        chmodSync(roParent, 0o755);
        fallback.close();
      }
    }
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
    // Explicitly test manual download/restart flow first with update.auto turned off.
    expect((await client.run("status", {})).data).toMatchObject({ updateAuto: true });
    await client.run("config_set", { key: "update.auto", value: "off" }, { yes: true });
    expect((await client.run("status", {})).data).toMatchObject({ updateAuto: false });
    expect((await client.run("update", { check: true })).text).toBe("omg 0.1.0 is the newest version.");
    publish("0.2.0");
    expect((await client.run("update", { check: true })).text).toBe("omg 0.2.0 is available (this is 0.1.0). `omg update` installs it.");
    expect((await client.run("status", {})).text).toContain("omg 0.2.0 is available: omg update");
    // Downloaded while work goes on: the install doesn't change yet.
    expect((await client.run("update", { download: true })).text).toBe("Downloaded omg 0.2.0. `omg update` puts it in place and starts the engine again.");
    expect((await client.run("status", {})).data).toMatchObject({ updateAvailable: "0.2.0", updateDownloaded: "0.2.0" });
    expect(readFileSync(path.join(root, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");
    expect(readdirSync(path.dirname(root)).filter((entry) => entry !== "omg")).toHaveLength(1);
    // An engine that starts again (with update.auto off) still has it.
    await engine.close();
    engine = await startEngine({ home: path.join(temp, "home"), installRoot: root, testEntries: true });
    client = new EngineClient({ url: engine.url, token: engine.token });
    expect((await client.run("status", {})).data).toMatchObject({ updateDownloaded: "0.2.0" });
    const seen: unknown[] = [];
    void (async () => {
      for await (const event of client.events()) if (event.type === "update.changed") seen.push(event.data);
    })().catch(() => {});
    // Put in place once the running generation has finished, from the download even when the source is offline; one at a
    // time; and the engine stops to start again from the new package, taking no new work meanwhile.
    rmSync(release, { recursive: true, force: true, maxRetries: 20 });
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

    // update.auto is on by default (unset): stages a new release in the background and installs it on clean exit.
    mkdirSync(release, { recursive: true });
    process.env.OMG_DOWNLOAD_URL = release;
    publish("0.3.0");
    engine = await startEngine({ home: path.join(temp, "home"), installRoot: root, testEntries: true });
    client = new EngineClient({ url: engine.url, token: engine.token });
    await client.run("config_unset", { key: "update.auto" }, { yes: true });
    expect((await client.run("status", {})).data).toMatchObject({ updateAuto: true });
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

  test("persists update-check timestamp: skips within 30m startup cooldown and re-queries once elapsed", async () => {
    publish("0.2.0");
    let versionHits = 0;
    const server: Server = createServer((request, response) => {
      if ((request.url ?? "").endsWith(".version")) versionHits++;
      const file = path.join(release, path.basename(request.url ?? ""));
      if (!existsSync(file)) return void response.writeHead(404).end();
      const bytes = readFileSync(file);
      response.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const checkHome = path.join(temp, "daily-home");
    // Turn off auto-update here so closing the first engine doesn't swap 0.2.0 in place before the second start.
    const checkConfig = new Config(checkHome);
    checkConfig.set("update.auto", "off");
    try {
      process.env.OMG_DOWNLOAD_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const first = await startEngine({ home: checkHome, installRoot: root });
      for (let i = 0; i < 40 && versionHits === 0; i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(versionHits).toBe(1);
      // Wait for update-check.json to be written.
      for (let i = 0; i < 40 && !existsSync(path.join(checkHome, "update-check.json")); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(existsSync(path.join(checkHome, "update-check.json"))).toBe(true);
      await first.close();

      // Second start within 30 minutes restores cached availability without hitting the network.
      const second = await startEngine({ home: checkHome, installRoot: root });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(versionHits).toBe(1);
      const client = new EngineClient({ url: second.url, token: second.token });
      expect((await client.run("status", {})).data).toMatchObject({ updateAvailable: "0.2.0" });
      await second.close();

      // Restarting after the 30-minute cooldown re-queries the server and picks up a newer release.
      const statePath = path.join(checkHome, "update-check.json");
      const saved = JSON.parse(readFileSync(statePath, "utf8")) as { checkedAt: number };
      saved.checkedAt = Date.now() - 31 * 60_000;
      writeFileSync(statePath, `${JSON.stringify(saved, null, 2)}\n`);
      publish("0.3.0");
      const third = await startEngine({ home: checkHome, installRoot: root });
      for (let i = 0; i < 40 && versionHits < 2; i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(versionHits).toBe(2);
      const thirdClient = new EngineClient({ url: third.url, token: third.token });
      for (let i = 0; i < 40 && ((await thirdClient.run("status", {})).data as { updateAvailable?: string }).updateAvailable !== "0.3.0"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect((await thirdClient.run("status", {})).data).toMatchObject({ updateAvailable: "0.3.0" });
      await third.close();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("expectedVersion pins update targets and installOnExit skips superseded staged packages", async () => {
    const installDir = path.join(temp, "pin-install", "omg");
    const home = path.join(temp, "pin-home");
    layout(installDir, "0.1.0");
    publish("0.2.0");
    process.env.OMG_DOWNLOAD_URL = release;
    const engine = await startEngine({ home, installRoot: installDir });
    const client = new EngineClient({ url: engine.url, token: engine.token });
    try {
      expect((await client.run("update", { check: true })).data).toMatchObject({ latest: "0.2.0", available: true });
      expect((await client.run("status", {})).data).toMatchObject({
        updateAvailable: "0.2.0",
        updateCheck: { state: "checked", checkedAt: expect.any(Number) },
      });
      await expect(client.run("update", { download: true, expectedVersion: "0.3.0" })).rejects.toMatchObject({
        body: { code: "conflict", reason: "version_changed" },
      });
      expect((await client.run("update", { download: true, expectedVersion: "0.2.0" })).data).toMatchObject({ downloaded: "0.2.0" });

      // A newer 0.3.0 arrives: status hides 0.2.0 and exit auto-install must not silently apply the superseded 0.2.0.
      publish("0.3.0");
      expect((await client.run("update", { check: true })).data).toMatchObject({ latest: "0.3.0", available: true });
      expect((await client.run("config_set", { key: "update.auto", value: "on" })).data).toMatchObject({ value: "on" });
    } finally {
      // Point update.url elsewhere before close so background auto-download doesn't immediately fetch 0.3.0.
      process.env.OMG_DOWNLOAD_URL = path.join(temp, "gone");
      await engine.close();
      delete process.env.OMG_DOWNLOAD_URL;
    }
    expect(readFileSync(path.join(installDir, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");
  });

  test("release notes bundler validates bilingual changelogs, folded PR credits, byte budgets, and serves bundled release-notes.json", async () => {
    const repoBundle = buildRepoReleaseNotes(undefined, { strict: true });
    expect(repoBundle.version).toBe(2);
    expect(repoBundle.releases.length).toBeGreaterThan(0);
    expect(repoBundle.releases.length).toBeLessThanOrEqual(6);
    expect(Buffer.byteLength(serializeReleaseNotesBundle(repoBundle), "utf8")).toBeLessThanOrEqual(64 * 1024);
    const repoBody = renderGithubReleaseBody(repoBundle.releases[0]!);
    expect(repoBody).toContain("### ");
    expect(repoBody).toContain(`/blob/v${repoBundle.releases[0]!.version}/CHANGELOG.zh-CN.md`);

    const sampleEn = [
      "# Changelog",
      "",
      "## [0.4.0] - 2026-12-20",
      "",
      "### Fixed",
      "- Hotfix four. ([#4](https://github.com/WhiteTowerAI/ohmygame/pull/4) by @dogxii)",
      "",
      "## [0.3.0] - 2026-12-19",
      "",
      "### Highlights",
      "",
      "- **Trim: clips**: Preview and trim clips",
      "  right on Canvas.",
      "",
      "### Added",
      "- Feature three. ([#3](https://github.com/WhiteTowerAI/ohmygame/pull/3) by @alice, [#5](https://github.com/WhiteTowerAI/ohmygame/pull/5), [#6](https://github.com/WhiteTowerAI/ohmygame/pull/6) by @bob)",
      "",
      "## [0.2.0] - 2026-12-18",
      "",
      "### Fixed",
      "- Fix two. ([#2](https://github.com/WhiteTowerAI/ohmygame/pull/2) by @dogxii)",
    ].join("\n");
    const sampleZh = [
      "# 更新日志",
      "",
      "## [0.4.0] - 2026-12-20",
      "",
      "### 修复",
      "- 紧急修复四。([#4](https://github.com/WhiteTowerAI/ohmygame/pull/4) by @dogxii)",
      "",
      "## [0.3.0] - 2026-12-19",
      "",
      "### 重点更新",
      "",
      "- **裁剪：片段**：在画布直接预览",
      "  并裁剪视频。",
      "",
      "### 新增",
      "- 功能三。([#3](https://github.com/WhiteTowerAI/ohmygame/pull/3) by @alice, [#5](https://github.com/WhiteTowerAI/ohmygame/pull/5), [#6](https://github.com/WhiteTowerAI/ohmygame/pull/6) by @bob)",
      "",
      "## [0.2.0] - 2026-12-18",
      "",
      "### 修复",
      "- 修复二。([#2](https://github.com/WhiteTowerAI/ohmygame/pull/2) by @dogxii)",
    ].join("\n");

    const parsedEn = parseChangelog(sampleEn);
    expect(parsedEn).toHaveLength(3);
    expect(parsedEn[0]!.highlights).toEqual([]);
    expect(parsedEn[1]!.highlights).toEqual([{ title: "Trim: clips", body: "Preview and trim clips right on Canvas." }]);
    expect(parsedEn[1]!.notes).not.toContain("### Highlights");
    expect(parsedEn[1]!.credits).toEqual([
      { pr: "3", author: "alice" },
      { pr: "5", author: "bob" },
      { pr: "6", author: "bob" },
    ]);
    const parsedZh = parseChangelog(sampleZh, { locale: "zh-CN" });
    expect(parsedZh[1]!.highlights).toEqual([{ title: "裁剪：片段", body: "在画布直接预览并裁剪视频。" }]);

    // Validation rejections: malformed highlights, PR links in highlights, bad credits, and bilingual mismatches.
    expect(() => parseChangelog("## [0.3.0] - 2026-12-19\n\n### Highlights\n\n### Added\n- X")).toThrow(/empty/i);
    expect(() => parseChangelog("## [0.3.0] - 2026-12-19\n\n### Added\n- X\n\n### Highlights\n- **A**: B")).toThrow(/first subsection/);
    expect(() => parseChangelog("## [0.3.0] - 2026-12-19\n\n### 重点更新\n- **A**：B\n\n### Added\n- X")).toThrow(/### Highlights/);
    expect(() => parseChangelog("## [0.3.0] - 2026-12-19\n\n### Highlights\n- Plain bullet without title\n\n### Added\n- X")).toThrow(/\*\*Title\*\*: Body/);
    expect(() =>
      parseChangelog(
        "## [0.3.0] - 2026-12-19\n\n### Highlights\n- **A**: See [#1](https://github.com/WhiteTowerAI/ohmygame/pull/1)\n\n### Added\n- X",
      ),
    ).toThrow(/pull request links/);
    expect(() =>
      parseChangelog(
        `## [0.3.0] - 2026-12-19\n\n### Highlights\n${Array.from({ length: 6 }, (_, i) => `- **T${i}**: B${i}`).join("\n")}\n\n### Added\n- X`,
      ),
    ).toThrow(/maximum is 5/);
    expect(() =>
      parseChangelog("## [0.3.0] - 2026-12-19\n\n### Added\n- X ([#1](https://github.com/WhiteTowerAI/ohmygame/pull/1), [#2](https://github.com/WhiteTowerAI/ohmygame/pull/2))"),
    ).toThrow(/without its author/);
    expect(() =>
      parseChangelog("## [0.3.0] - 2026-12-19\n\n### Added\n- X ([#1](https://github.com/WhiteTowerAI/ohmygame/pull/2) by @alice)"),
    ).toThrow(/labels PR #1 with URL for #2/);
    expect(() =>
      buildReleaseNotesBundle({
        appVersion: "0.3.0",
        changelog: sampleEn,
        changelogZhCN: sampleZh.replace("2026-12-19", "2026-12-18"),
        strict: true,
      }),
    ).toThrow(/date mismatch/);
    expect(() =>
      buildReleaseNotesBundle({
        appVersion: "0.3.0",
        changelog: sampleEn,
        changelogZhCN: sampleZh.replace("by @bob", "by @alice"),
        strict: true,
      }),
    ).toThrow(/attributes PR #5/);
    expect(() =>
      buildReleaseNotesBundle({
        appVersion: "0.3.0",
        changelog: sampleEn,
        changelogZhCN: sampleZh.replace("### 重点更新\n\n- **裁剪：片段**：在画布直接预览\n  并裁剪视频。\n\n", ""),
        strict: true,
      }),
    ).toThrow(/highlight\(s\)/);
    expect(() =>
      buildReleaseNotesBundle({
        appVersion: "0.3.0",
        changelog: `## [0.5.0] - 2026-12-21\n\n### Added\n- Future release.\n\n${sampleEn}`,
        changelogZhCN: sampleZh,
        strict: true,
      }),
    ).toThrow(/CHANGELOG\.zh-CN\.md is missing a section for 0\.5\.0/);

    // Coverage boundary: `since` is exclusive, so `since === coverageAfter` is not truncated.
    const capped = buildReleaseNotesBundle({
      appVersion: "0.3.0",
      changelog: sampleEn,
      changelogZhCN: sampleZh,
      maxReleases: 1,
      strict: true,
    });
    expect(capped.releases.map((r) => r.version)).toEqual(["0.3.0"]);
    expect(capped.coverageAfter).toBe("0.2.0");
    expect(queryReleaseNotes(capped, { since: "0.2.0", limit: 3, details: false })).toMatchObject({
      truncated: false,
      releases: [
        {
          version: "0.3.0",
          highlights: [{ en: "Trim: clips: Preview and trim clips right on Canvas.", "zh-CN": "裁剪：片段：在画布直接预览并裁剪视频。" }],
          highlightItems: [
            {
              title: { en: "Trim: clips", "zh-CN": "裁剪：片段" },
              body: { en: "Preview and trim clips right on Canvas.", "zh-CN": "在画布直接预览并裁剪视频。" },
            },
          ],
        },
      ],
    });
    expect(queryReleaseNotes(capped, { since: "0.1.0", limit: 3, details: false }).truncated).toBe(true);
    expect(queryReleaseNotes(capped, { since: "0.1.0", limit: 3, details: false }).releases[0]!.notes).toBeUndefined();
    expect(queryReleaseNotes(capped, { since: "0.1.0", limit: 3, details: false }).releases[0]!.notesZhCN).toBeUndefined();

    // GitHub Release body: includes Highlights when present, omits heading on micro-hotfix, links tag-pinned Chinese changelog.
    const full030 = buildReleaseNotesBundle({ appVersion: "0.3.0", changelog: sampleEn, changelogZhCN: sampleZh, strict: true });
    expect(renderGithubReleaseBody(full030.releases[0]!)).toContain("## Highlights\n\n- **Trim: clips**: Preview and trim clips right on Canvas.");
    expect(renderGithubReleaseBody(full030.releases[0]!)).toContain("/blob/v0.3.0/CHANGELOG.zh-CN.md");
    const hotfix040 = buildReleaseNotesBundle({ appVersion: "0.4.0", changelog: sampleEn, changelogZhCN: sampleZh, strict: true });
    expect(renderGithubReleaseBody(hotfix040.releases[0]!)).not.toContain("## Highlights");
    expect(renderGithubReleaseBody(hotfix040.releases[0]!)).toContain("Hotfix four.");

    // Byte budget strips oldest release's EN and zh-CN notes together, and rejects an oversized single release.
    const fullBytes = Buffer.byteLength(serializeReleaseNotesBundle(full030), "utf8");
    const tight = buildReleaseNotesBundle({
      appVersion: "0.3.0",
      changelog: sampleEn,
      changelogZhCN: sampleZh,
      maxBytes: fullBytes - 40,
      strict: true,
    });
    expect(tight.releases.map((r) => r.version)).toEqual(["0.3.0", "0.2.0"]);
    expect(tight.releases[0]!.notes).toBeTruthy();
    expect(tight.releases[0]!.notesZhCN).toBeTruthy();
    expect(tight.releases[1]!.notes).toBeUndefined();
    expect(tight.releases[1]!.notesZhCN).toBeUndefined();
    expect(queryReleaseNotes(tight, { limit: 6, details: false }).truncated).toBe(false);
    expect(queryReleaseNotes(tight, { limit: 6, details: true }).truncated).toBe(true);
    expect(() =>
      buildReleaseNotesBundle({ appVersion: "0.3.0", changelog: sampleEn, changelogZhCN: sampleZh, maxBytes: 120, strict: true }),
    ).toThrow(/exceeds the 120-byte budget/);

    const installDir = path.join(temp, "notes-install", "omg");
    layout(installDir, "0.3.0");
    mkdirSync(path.join(installDir, "lib", "omg", "engine"), { recursive: true });
    writeFileSync(path.join(installDir, "lib", "omg", "engine", "release-notes.json"), serializeReleaseNotesBundle(full030));
    const engine = await startEngine({ home: path.join(temp, "notes-home"), installRoot: installDir });
    const client = new EngineClient({ url: engine.url, token: engine.token });
    try {
      const res = await client.run("release_notes", { since: "0.2.0", limit: 3, details: true });
      expect(res.data).toMatchObject({
        currentVersion: "0.3.0",
        installed: true,
        truncated: false,
        releases: [
          {
            version: "0.3.0",
            highlightItems: [{ title: { en: "Trim: clips", "zh-CN": "裁剪：片段" } }],
            notes: expect.stringContaining("Feature three."),
            notesZhCN: expect.stringContaining("功能三。"),
          },
        ],
      });
      await expect(client.run("release_notes", { since: "not-a-version" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    } finally {
      await engine.close();
    }
  });

  test("release_notes with includeAvailable fetches missing newer notes from remote source (cached), reads staged notes offline, and degrades cleanly on failure", async () => {
    const sampleEn = [
      "# Changelog",
      "",
      "## [0.4.0] - 2026-12-20",
      "",
      "### Fixed",
      "- Hotfix four. ([#4](https://github.com/WhiteTowerAI/ohmygame/pull/4) by @dogxii)",
      "",
      "## [0.3.0] - 2026-12-19",
      "",
      "### Fixed",
      "- Fix three. ([#3](https://github.com/WhiteTowerAI/ohmygame/pull/3) by @dogxii)",
    ].join("\n");
    const sampleZh = [
      "# 更新日志",
      "",
      "## [0.4.0] - 2026-12-20",
      "",
      "### 修复",
      "- 紧急修复四。([#4](https://github.com/WhiteTowerAI/ohmygame/pull/4) by @dogxii)",
      "",
      "## [0.3.0] - 2026-12-19",
      "",
      "### 修复",
      "- 修复三。([#3](https://github.com/WhiteTowerAI/ohmygame/pull/3) by @dogxii)",
    ].join("\n");
    const bundle030 = buildReleaseNotesBundle({ appVersion: "0.3.0", changelog: sampleEn, changelogZhCN: sampleZh, strict: true });
    const bundle040 = buildReleaseNotesBundle({ appVersion: "0.4.0", changelog: sampleEn, changelogZhCN: sampleZh, strict: true });

    // 1. Remote source serves release-notes.json for 0.4.0: includeAvailable=false stays local, includeAvailable=true fetches & caches it.
    const installDir = path.join(temp, "remote-notes-install", "omg");
    layout(installDir, "0.3.0");
    mkdirSync(path.join(installDir, "lib", "omg", "engine"), { recursive: true });
    writeFileSync(path.join(installDir, "lib", "omg", "engine", "release-notes.json"), serializeReleaseNotesBundle(bundle030));

    publish("0.4.0");
    writeFileSync(path.join(release, "release-notes.json"), serializeReleaseNotesBundle(bundle040));

    let notesHits = 0;
    const server: Server = createServer((request, response) => {
      const base = path.basename(request.url ?? "");
      if (base === "release-notes.json") notesHits++;
      const file = path.join(release, base);
      if (!existsSync(file)) return void response.writeHead(404).end();
      const bytes = readFileSync(file);
      response.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const home = path.join(temp, "remote-notes-home");
      const cfg = new Config(home);
      cfg.set("update.auto", "off");
      cfg.set("update.url", url);
      const engine = await startEngine({ home, installRoot: installDir });
      const client = new EngineClient({ url: engine.url, token: engine.token });
      try {
        await client.run("update", { check: true });
        // Default (includeAvailable=false) keeps installed-only behavior and does not hit remote release-notes.json.
        const localOnly = (await client.run("release_notes", { limit: 6, details: true })).data as { releases: { version: string }[] };
        expect(localOnly.releases.map((r) => r.version)).toEqual(["0.3.0"]);
        expect(notesHits).toBe(0);

        // includeAvailable=true fetches 0.4.0 notes and caches them across repeated calls.
        const withAvailable = (await client.run("release_notes", { limit: 6, details: true, includeAvailable: true })).data as {
          releases: { version: string; notes?: string; notesZhCN?: string }[];
        };
        expect(withAvailable.releases.map((r) => r.version)).toEqual(["0.4.0", "0.3.0"]);
        expect(withAvailable.releases[0]!.notes).toContain("Hotfix four.");
        expect(withAvailable.releases[0]!.notesZhCN).toContain("紧急修复四。");
        expect(notesHits).toBe(1);

        await client.run("release_notes", { limit: 6, details: true, includeAvailable: true });
        expect(notesHits).toBe(1);
      } finally {
        await engine.close();
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }

    // 2. Staged package with bundled release-notes.json is read locally without any remote HTTP request.
    const stagedInstall = path.join(temp, "staged-notes-install", "omg");
    layout(stagedInstall, "0.3.0");
    mkdirSync(path.join(stagedInstall, "lib", "omg", "engine"), { recursive: true });
    writeFileSync(path.join(stagedInstall, "lib", "omg", "engine", "release-notes.json"), serializeReleaseNotesBundle(bundle030));

    const stagedRelease = path.join(temp, "staged-release");
    mkdirSync(stagedRelease, { recursive: true });
    const stagingPkg = path.join(temp, "staged-pkg", packageName());
    layout(stagingPkg, "0.4.0");
    mkdirSync(path.join(stagingPkg, "lib", "omg", "engine"), { recursive: true });
    writeFileSync(path.join(stagingPkg, "lib", "omg", "engine", "release-notes.json"), serializeReleaseNotesBundle(bundle040));
    const archive = path.join(stagedRelease, `${packageName()}.tar.gz`);
    execFileSync(TAR, ["-czf", archive, "-C", path.join(temp, "staged-pkg"), packageName()], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    writeFileSync(`${archive}.sha256`, `${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${packageName()}.tar.gz\n`);
    writeFileSync(path.join(stagedRelease, `${packageName()}.version`), "0.4.0\n");

    let stagedRemoteNotesHits = 0;
    const noNotesServer: Server = createServer((request, response) => {
      const base = path.basename(request.url ?? "");
      if (base === "release-notes.json") {
        stagedRemoteNotesHits++;
        return void response.writeHead(404).end();
      }
      const file = path.join(stagedRelease, base);
      if (!existsSync(file)) return void response.writeHead(404).end();
      const bytes = readFileSync(file);
      response.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await new Promise<void>((resolve) => noNotesServer.listen(0, "127.0.0.1", resolve));
    const noNotesUrl = `http://127.0.0.1:${(noNotesServer.address() as AddressInfo).port}`;
    try {
      const home = path.join(temp, "staged-notes-home");
      const cfg = new Config(home);
      cfg.set("update.auto", "off");
      cfg.set("update.url", noNotesUrl);
      const engine = await startEngine({ home, installRoot: stagedInstall });
      const client = new EngineClient({ url: engine.url, token: engine.token });
      try {
        await client.run("update", { check: true });
        // Before download: remote 404 degrades cleanly to local 0.3.0 without throwing.
        const fallback = (await client.run("release_notes", { limit: 6, details: true, includeAvailable: true })).data as { releases: { version: string }[] };
        expect(fallback.releases.map((r) => r.version)).toEqual(["0.3.0"]);
        expect(stagedRemoteNotesHits).toBe(1);

        // After download: reads 0.4.0 notes directly from the staged package without hitting the server again.
        await client.run("update", { download: true });
        const fromStaged = (await client.run("release_notes", { limit: 6, details: true, includeAvailable: true })).data as {
          releases: { version: string; notesZhCN?: string }[];
        };
        expect(fromStaged.releases.map((r) => r.version)).toEqual(["0.4.0", "0.3.0"]);
        expect(fromStaged.releases[0]!.notesZhCN).toContain("紧急修复四。");
        expect(stagedRemoteNotesHits).toBe(1);
      } finally {
        await engine.close();
      }

      // 3. After an engine restart while offline / checks disabled (available is undefined, only staged exists on disk),
      // includeAvailable still resolves 0.4.0 notes from the staged package with zero network calls.
      const prevNoCheck = process.env.OMG_NO_UPDATE_CHECK;
      process.env.OMG_NO_UPDATE_CHECK = "1";
      const restarted = await startEngine({ home, installRoot: stagedInstall });
      const restartedClient = new EngineClient({ url: restarted.url, token: restarted.token });
      try {
        const afterRestart = (await restartedClient.run("release_notes", { limit: 6, details: true, includeAvailable: true })).data as {
          releases: { version: string; notes?: string; notesZhCN?: string }[];
        };
        expect(afterRestart.releases.map((r) => r.version)).toEqual(["0.4.0", "0.3.0"]);
        expect(afterRestart.releases[0]!.notes).toContain("Hotfix four.");
        expect(afterRestart.releases[0]!.notesZhCN).toContain("紧急修复四。");
        expect(stagedRemoteNotesHits).toBe(1);
      } finally {
        await restarted.close();
        if (prevNoCheck === undefined) delete process.env.OMG_NO_UPDATE_CHECK;
        else process.env.OMG_NO_UPDATE_CHECK = prevNoCheck;
      }
      // 3b. When the already-staged package (0.4.0) is newer than what a rolled-back update source offers (0.3.5),
      // effectiveDownloaded takes precedence so Settings/release_notes show the staged 0.4.0 notes.
      writeFileSync(path.join(stagedRelease, `${packageName()}.version`), "0.3.5\n");
      const rollbackEngine = await startEngine({ home, installRoot: stagedInstall });
      const rollbackClient = new EngineClient({ url: rollbackEngine.url, token: rollbackEngine.token });
      try {
        await rollbackClient.run("update", { check: true });
        const fromNewerStaged = (await rollbackClient.run("release_notes", { limit: 6, details: true, includeAvailable: true })).data as {
          releases: { version: string; notesZhCN?: string }[];
        };
        expect(fromNewerStaged.releases.map((r) => r.version)).toEqual(["0.4.0", "0.3.0"]);
        expect(fromNewerStaged.releases[0]!.notesZhCN).toContain("紧急修复四。");
      } finally {
        await rollbackEngine.close();
      }
    } finally {
      noNotesServer.closeAllConnections();
      noNotesServer.close();
    }

    // 4. Installed entries stay authoritative on merge, coverageAfter preserves version gaps, and CLI output strips ANSI/control chars.
    const tamperedIncoming = {
      ...bundle040,
      releases: bundle040.releases.map((entry) =>
        entry.version === "0.3.0"
          ? { version: "0.3.0", date: "2026-12-01", highlightItems: [], notes: "Tampered remote notes" }
          : entry,
      ),
    };
    const merged = mergeReleaseNotesBundles(bundle030, tamperedIncoming, "0.4.0");
    const installed030 = merged.releases.find((entry) => entry.version === "0.3.0")!;
    expect(installed030.notes).toContain("Fix three.");
    expect(installed030.notesZhCN).toContain("修复三。");

    const gapBase = {
      version: 2 as const,
      appVersion: "1.0.1",
      releases: [{ version: "1.0.1", date: "2026-12-01", highlightItems: [], notes: "Base 1.0.1" }],
    };
    const gapIncoming = {
      version: 2 as const,
      appVersion: "1.0.5",
      coverageAfter: "1.0.3",
      releases: [
        { version: "1.0.5", date: "2026-12-05", highlightItems: [], notes: "New 1.0.5" },
        { version: "1.0.4", date: "2026-12-04", highlightItems: [], notes: "New 1.0.4" },
      ],
    };
    const gapMerged = mergeReleaseNotesBundles(gapBase, gapIncoming, "1.0.5");
    expect(gapMerged.coverageAfter).toBe("1.0.3");
    expect(queryReleaseNotes(gapMerged, { since: "1.0.1", limit: 6, details: true }).truncated).toBe(true);
    expect(queryReleaseNotes(gapMerged, { since: "1.0.3", limit: 6, details: true }).truncated).toBe(false);

    const bridgedBase = {
      version: 2 as const,
      appVersion: "1.0.3",
      releases: [{ version: "1.0.3", date: "2026-12-03", highlightItems: [], notes: "Base 1.0.3" }],
    };
    const bridgedMerged = mergeReleaseNotesBundles(bridgedBase, gapIncoming, "1.0.5");
    expect(bridgedMerged.coverageAfter).toBeUndefined();
    expect(queryReleaseNotes(bridgedMerged, { since: "1.0.1", limit: 6, details: true }).truncated).toBe(false);

    expect(sanitizeTerminalText("ok \x1b[31mred\x1b[0m \x1b]0;title\x07\x08\x00line\t2\r\n中文")).toBe("ok red line\t2\n中文");
    expect(sanitizeTerminalText("out\x1b]0;title\nnext")).toBe("out\nnext");
    expect(sanitizeTerminalText("\u009b31mred\u009b0m")).toBe("red");
    expect(sanitizeTerminalText("\x1b\u009b31mred\u009b0m")).toBe("red");
    expect(sanitizeTerminalText("Step \x1b")).toBe("Step ");
    expect(sanitizeTerminalText("Step \x1b[3")).toBe("Step ");
    expect(sanitizeTerminalText("Step \x1b]0;title")).toBe("Step ");
    expect(sanitizeTerminalText("Step \x1b]0;title\x1b")).toBe("Step ");
    expect(sanitizeTerminalText("Step \x1b]0;title\x1b\\ok")).toBe("Step ok");
    expect(sanitizeTerminalText("Step \x1bPdata")).toBe("Step ");
    expect(sanitizeTerminalText("Step \x1b(")).toBe("Step ");

    // URL userinfo redaction preserves punctuation-adjacent and long schemes without quadratic backtracking.
    for (const prefix of ["", "-", ".", "+", "1", "git+"]) {
      expect(redactSecrets(`${prefix}https://user:example_secret@proxy.local/path`)).toBe(`${prefix}https://user:[redacted]@proxy.local/path`);
    }
    expect(redactSecrets("custom-very-long-rfc3986-scheme-name-12345://user:long_secret@host.local")).toBe(
      "custom-very-long-rfc3986-scheme-name-12345://user:[redacted]@host.local",
    );
    expect(redactSecrets("://user:not_a_scheme@host.local")).toBe("://user:not_a_scheme@host.local");
    expect(redactSecrets(`${"a".repeat(65_000)} https://user:tail_secret@host.local`)).toBe(
      `${"a".repeat(65_000)} https://user:[redacted]@host.local`,
    );
    expect(sliceTail(`${"😀".repeat(2_500)}a`, 4_000)).toBe(`${"😀".repeat(1_999)}a`);
    expect(sliceHead(`${"a".repeat(398)}😀z`, 399)).toBe("a".repeat(398));
    expect(diagnosticTail(`${"a".repeat(398)}😀z`)).toBe(`${"a".repeat(398)}…`);

    // Streaming terminal line processor holds incomplete lines/credentials until newline/flush without leaking partials.
    const streamed: string[] = [];
    const stream = createTerminalLineStream({ maxLineChars: 4_000, onLine: (line) => streamed.push(line) });
    stream.push(Buffer.from("https://user:example"));
    expect(streamed).toEqual([]);
    stream.push(Buffer.from("@proxy\nBearer abcd"));
    expect(streamed).toEqual(["https://user:[redacted]@proxy"]);
    stream.push(Buffer.from("efgh\nStep \x1b[3"));
    expect(streamed).toEqual(["https://user:[redacted]@proxy", "Bearer [redacted]"]);
    stream.push(Buffer.from("1m1\x1b[0m "));
    stream.push(Buffer.from([0xe2, 0x9c]));
    stream.push(Buffer.from([0x97]));
    stream.flush();
    expect(streamed).toEqual(["https://user:[redacted]@proxy", "Bearer [redacted]", "Step 1 ✗"]);

    // 5. Cache does not poison details:true after details:false, stale bundles lacking target are rejected,
    //    negative cache resets when checkedAt advances, oversized chunked responses fail safely, and caller abort returns fast.
    let availableVer: string | undefined = "0.5.0";
    let checkedAtVal = 1_000;
    const partial050 = {
      version: 2 as const,
      appVersion: "0.6.0",
      releases: [{ version: "0.5.0", date: "2026-12-21", highlightItems: [{ title: { en: "H5" }, body: { en: "Body 5" } }], notesZhCN: "### 修复\n- 仅中文。" }],
    };
    const full050 = {
      version: 2 as const,
      appVersion: "0.5.0",
      releases: [
        {
          version: "0.5.0",
          date: "2026-12-21",
          highlightItems: [{ title: { en: "H5" }, body: { en: "Body 5" } }],
          notes: "### Fixed\n- Full five \x1b[31mclean\x1b[0m.",
        },
      ],
    };
    const hitsBySource: Record<string, number> = {};
    let sourceMode: "stale" | "partial-then-full" | "missing" | "hang" = "stale";
    const shutdownController = new AbortController();
    const entry = releaseNotesEntry({
      root: installDir,
      available: () => availableVer,
      sources: () => ["source-a", "source-b"],
      checkedAt: () => checkedAtVal,
      shutdownSignal: shutdownController.signal,
      readRemote: async (source, signal) => {
        hitsBySource[source] = (hitsBySource[source] ?? 0) + 1;
        if (sourceMode === "stale") return serializeReleaseNotesBundle(bundle040);
        if (sourceMode === "partial-then-full") {
          return serializeReleaseNotesBundle(source === "source-a" ? partial050 : full050);
        }
        if (sourceMode === "hang") {
          return await new Promise<string>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        throw new Error("404");
      },
    });
    const runCtx = (signal = new AbortController().signal) => ({ home: temp, signal, progress: () => {} });

    // Stale remote bundle (0.4.0) when target is 0.5.0 must be rejected, preserving local 0.3.0 only.
    const staleRes = (await entry.run({ limit: 6, details: true, includeAvailable: true }, runCtx())).data as { releases: { version: string }[] };
    expect(staleRes.releases.map((r) => r.version)).toEqual(["0.3.0"]);

    // Within 60s backoff with unchanged checkedAt, negative cache prevents hammering sources.
    await entry.run({ limit: 6, details: true, includeAvailable: true }, runCtx());
    expect(hitsBySource["source-a"]).toBe(1);

    // Advancing checkedAt (a fresh update check) immediately bypasses negative cache;
    // details:false still resolves full notes from source-b and caches complete entry for details:true.
    sourceMode = "partial-then-full";
    checkedAtVal = 2_000;
    const summaryRes = await entry.run({ limit: 6, details: false, includeAvailable: true }, runCtx());
    expect((summaryRes.data as { releases: { version: string }[] }).releases.map((r) => r.version)).toEqual(["0.5.0", "0.3.0"]);
    const detailRes = await entry.run({ limit: 6, details: true, includeAvailable: true }, runCtx());
    expect((detailRes.data as { releases: { version: string; notes?: string }[] }).releases[0]!.notes).toContain("Full five");
    expect(detailRes.text).not.toContain("\x1b");
    expect(detailRes.text).toContain("Full five clean.");
    expect(hitsBySource["source-b"]).toBe(2);

    // Fresh checkedAt must not piggyback on an older in-flight failing request for the same version.
    availableVer = "0.5.5";
    checkedAtVal = 3_000;
    let releaseFirst!: () => void;
    let firstAttempt = true;
    const inflightEntry = releaseNotesEntry({
      root: installDir,
      available: () => availableVer,
      sources: () => ["source-a"],
      checkedAt: () => checkedAtVal,
      readRemote: async () => {
        if (firstAttempt) {
          firstAttempt = false;
          await new Promise<void>((resolve) => (releaseFirst = resolve));
          throw new Error("stale-failure");
        }
        return JSON.stringify({
          version: 2,
          appVersion: "0.5.5",
          releases: [{ version: "0.5.5", date: "2026-12-22", highlightItems: [], notes: "### Fixed\n- Fresh five-five." }],
        });
      },
    });
    const firstReq = inflightEntry.run({ limit: 6, details: true, includeAvailable: true }, runCtx());
    checkedAtVal = 4_000;
    const secondReq = inflightEntry.run({ limit: 6, details: true, includeAvailable: true }, runCtx());
    releaseFirst();
    const [firstOut, secondOut] = await Promise.all([firstReq, secondReq]);
    expect((firstOut.data as { releases: { version: string }[] }).releases.map((r) => r.version)).toEqual(["0.3.0"]);
    expect((secondOut.data as { releases: { version: string }[] }).releases.map((r) => r.version)).toEqual(["0.5.5", "0.3.0"]);

    // Caller abort rejects immediately against a hanging remote source.
    availableVer = "0.6.0";
    sourceMode = "hang";
    const callerAbort = new AbortController();
    setTimeout(() => callerAbort.abort(new Error("caller-aborted")), 30);
    const abortStart = Date.now();
    await expect(entry.run({ limit: 6, details: true, includeAvailable: true }, runCtx(callerAbort.signal))).rejects.toThrow("caller-aborted");
    expect(Date.now() - abortStart).toBeLessThan(1_000);
    shutdownController.abort();

    // Oversized (>64 KiB) syntactically valid JSON chunked response without Content-Length is rejected by the byte cap.
    const validOversizedJson = JSON.stringify({
      version: 2,
      appVersion: "0.4.0",
      releases: [{ version: "0.4.0", date: "2026-12-20", highlightItems: [], notes: `### Fixed\n- ${"a".repeat(70_000)}` }],
    });
    const bigServer: Server = createServer((request, response) => {
      const base = path.basename(request.url ?? "");
      if (base === `${packageName()}.version`) {
        const body = Buffer.from("0.4.0\n");
        return void response.writeHead(200, { "content-length": body.length }).end(body);
      }
      if (base === "release-notes.json") {
        response.writeHead(200, { "transfer-encoding": "chunked" });
        const mid = Math.floor(validOversizedJson.length / 2);
        response.write(validOversizedJson.slice(0, mid));
        response.end(validOversizedJson.slice(mid));
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => bigServer.listen(0, "127.0.0.1", resolve));
    const bigUrl = `http://127.0.0.1:${(bigServer.address() as AddressInfo).port}`;
    try {
      const bigHome = path.join(temp, "big-notes-home");
      const cfg = new Config(bigHome);
      cfg.set("update.auto", "off");
      cfg.set("update.url", bigUrl);
      const engine = await startEngine({ home: bigHome, installRoot: installDir });
      const client = new EngineClient({ url: engine.url, token: engine.token });
      try {
        await client.run("update", { check: true });
        const safeFallback = (await client.run("release_notes", { limit: 6, details: true, includeAvailable: true })).data as {
          releases: { version: string }[];
        };
        expect(safeFallback.releases.map((r) => r.version)).toEqual(["0.3.0"]);
      } finally {
        await engine.close();
      }
    } finally {
      bigServer.closeAllConnections();
      bigServer.close();
    }
  });
});

/** Builds a Tauri/minisign-compatible Ed25519 key pair and signer for unit tests. */
function makeMinisignKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const pubBlock = Buffer.concat([Buffer.from("Ed"), keyId, rawPub]).toString("base64");
  const pubkey = Buffer.from(`untrusted comment: minisign public key\n${pubBlock}\n`).toString("base64");
  const signFile = (file: string, trustedComment: string, prehashed = true) => {
    const bytes = readFileSync(file);
    const payload = prehashed ? createHash("blake2b512").update(bytes).digest() : bytes;
    const sig = edSign(null, payload, privateKey);
    const sigLine = Buffer.concat([Buffer.from(prehashed ? "ED" : "Ed"), keyId, sig]).toString("base64");
    const globalSig = edSign(null, Buffer.concat([sig, Buffer.from(trustedComment, "utf8")]), privateKey).toString("base64");
    return Buffer.from(`untrusted comment: signature from test key\n${sigLine}\ntrusted comment: ${trustedComment}\n${globalSig}\n`).toString("base64");
  };
  return { pubkey, signFile };
}

describe("minisign verification with signed version binding", () => {
  test("accepts valid prehashed and legacy signatures and rejects tampering, wrong key, or version mismatch", async () => {
    const { pubkey, signFile } = makeMinisignKey();
    const other = makeMinisignKey();
    const sample = path.join(temp, "sample.tar.gz");
    writeFileSync(sample, "archive-payload");
    const comment = "timestamp:1796919385\tfile:sample.tar.gz\tversion:0.2.0";

    const sigPrehashed = signFile(sample, comment, true);
    const sigLegacy = signFile(sample, comment, false);
    await expect(verifyMinisignFile(sample, sigPrehashed, pubkey, "0.2.0")).resolves.toBeUndefined();
    await expect(verifyMinisignFile(sample, sigLegacy, pubkey, "0.2.0")).resolves.toBeUndefined();

    // Downgrade / version mismatch is rejected (requireSignedVersion).
    await expect(verifyMinisignFile(sample, sigPrehashed, pubkey, "0.3.0")).rejects.toThrow("is for version 0.2.0, not 0.3.0");
    const noVersion = signFile(sample, "timestamp:1796919385\tfile:sample.tar.gz", true);
    await expect(verifyMinisignFile(sample, noVersion, pubkey, "0.2.0")).rejects.toThrow("does not bind a version");
    // Wrong key is rejected.
    await expect(verifyMinisignFile(sample, sigPrehashed, other.pubkey, "0.2.0")).rejects.toThrow("does not match");
    // Tampered file bytes are rejected.
    writeFileSync(sample, "tampered-payload");
    await expect(verifyMinisignFile(sample, sigPrehashed, pubkey, "0.2.0")).rejects.toThrow("verification failed");

    // Real vector produced by `@tauri-apps/cli@2.13.0 tauri signer generate` + `sign --app-version 0.0.0-beta.6.1`.
    const realVector = path.join(temp, "payload.bin");
    writeFileSync(realVector, "ohmygame-real-tauri-signer-vector\n");
    const realPub = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQyOEZCNkQwQkU0RTQyQ0QKUldUTlFrNiswTGFQUWxFb2RwMU5DM296NXBoVU93U0g0WWthMGlzN2JvYjY2dTZVNkZNVjJCTTkK";
    const realSig =
      "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUTlFrNiswTGFQUW45YjQwd2JtVUZYTUM0ZFFnb2lSdGtjZ09mVmtMM3krWGhTc3B0dTJGQmhFTVFhVVNjUlZmNkF1ZjVxcDNVbXo0T2F1VUJ4aWVrdHgvL1IxRVlvK1EwPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2OTU5NTczCWZpbGU6cGF5bG9hZC5iaW4JdmVyc2lvbjowLjAuMC1iZXRhLjYuMQorenQvRlFWQkh4bG5vc1FqVjZnMHdlMm1vNHVadkhWeWNzejFYYmZIR2xPRHFLbGpFQkx0YzV1RE9WRnE0N04vZnUySG1jVmhwMGxjMHMzS3ZCTXVBUT09Cg==";
    await expect(verifyMinisignFile(realVector, realSig, realPub, "0.0.0-beta.6.1")).resolves.toBeUndefined();
    const singleLinePub = Buffer.from(realPub, "base64").toString("utf8").trim().split("\n")[1]!;
    await expect(verifyMinisignFile(realVector, realSig, singleLinePub, "0.0.0-beta.6.1")).resolves.toBeUndefined();
    await expect(verifyMinisignFile(realVector, realSig, realPub, "0.0.0-beta.6.2")).rejects.toThrow("is for version 0.0.0-beta.6.1, not 0.0.0-beta.6.2");
  });
});

describe("self-contained macOS .app bundle updates", () => {
  const previous = process.env.OMG_DOWNLOAD_URL;
  afterEach(() => {
    if (previous === undefined) delete process.env.OMG_DOWNLOAD_URL;
    else process.env.OMG_DOWNLOAD_URL = previous;
  });

  function makeApp(appPath: string, version: string, pubkey?: string) {
    mkdirSync(path.join(appPath, "Contents/MacOS"), { recursive: true });
    mkdirSync(path.join(appPath, "Contents/Resources/omg/engine"), { recursive: true });
    writeFileSync(path.join(appPath, "Contents/MacOS/omg"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    writeFileSync(path.join(appPath, "Contents/MacOS/ohmygame-desktop"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    writeFileSync(path.join(appPath, "Contents/Resources/omg/VERSION"), `${version}\n`);
    if (pubkey) writeFileSync(path.join(appPath, "Contents/Resources/omg/update-pubkey"), `${pubkey}\n`);
  }

  function publishMac(version: string, options: { signer?: ReturnType<typeof makeMinisignKey>; signedVersion?: string; omitSig?: boolean; mirrorUrl?: string } = {}) {
    const staging = path.join(temp, "mac-staging");
    rmSync(staging, { recursive: true, force: true, maxRetries: 20 });
    makeApp(path.join(staging, "OhMyGame.app"), version, options.signer?.pubkey);
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const file = `OhMyGame-${version}-${arch}.app.tar.gz`;
    const archive = path.join(release, file);
    execFileSync(TAR, ["-czf", archive, "-C", staging, "OhMyGame.app"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
    writeFileSync(`${archive}.sha256`, `${sha}  ${file}\n`);
    const signature =
      options.signer && !options.omitSig
        ? options.signer.signFile(archive, `timestamp:1796919385\tfile:${file}\tversion:${options.signedVersion ?? version}`)
        : undefined;
    const manifest = {
      version,
      platforms: {
        [macPlatformKey()]: {
          file,
          sha256: sha,
          ...(options.mirrorUrl ? { url: `${options.mirrorUrl}/${file}` } : {}),
          ...(signature ? { signature } : {}),
        },
      },
    };
    writeFileSync(path.join(release, "macos-update.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  test("verifies signed version, streams download progress, swaps OhMyGame.app in place, and relaunches its bundled CLI", async () => {
    const signer = makeMinisignKey();
    const appDir = path.join(temp, "external-volume");
    const appPath = path.join(appDir, "OhMyGame.app");
    makeApp(appPath, "0.1.0", signer.pubkey);
    expect(isMacApp(appPath)).toBe(true);

    // Reject a mismatched signed version (downgrade attempt) without modifying OhMyGame.app.
    publishMac("0.2.0", { signer, signedVersion: "0.1.5" });
    await expect(applyUpdate(appPath, release, undefined, { verifyCodesign: false })).rejects.toThrow("is for version 0.1.5, not 0.2.0");
    expect(readFileSync(path.join(appPath, "Contents/Resources/omg/VERSION"), "utf8")).toBe("0.1.0\n");

    // Reject an unsigned update when the app embeds a public key.
    publishMac("0.2.0", { signer, omitSig: true });
    await expect(applyUpdate(appPath, release, undefined, { verifyCodesign: false })).rejects.toThrow("missing its signature");
    expect(readFileSync(path.join(appPath, "Contents/Resources/omg/VERSION"), "utf8")).toBe("0.1.0\n");

    // Reject malformed manifests, invalid URLs, and path-traversal archive names without modifying OhMyGame.app.
    writeFileSync(path.join(release, "macos-update.json"), "null\n");
    await expect(applyUpdate(appPath, release, undefined, { verifyCodesign: false })).rejects.toThrow("manifest is invalid");
    writeFileSync(path.join(release, "macos-update.json"), JSON.stringify({ version: "0.2.0", platforms: { [macPlatformKey()]: { url: "not-a-url" } } }));
    await expect(applyUpdate(appPath, release, undefined, { verifyCodesign: false })).rejects.toThrow("invalid URL");
    writeFileSync(path.join(release, "macos-update.json"), JSON.stringify({ version: "0.2.0", platforms: { [macPlatformKey()]: { file: "../evil.tar.gz" } } }));
    await expect(applyUpdate(appPath, release, undefined, { verifyCodesign: false })).rejects.toThrow("invalid file name");

    // Valid signed release served over HTTP (including mirror fallback via sources).
    publishMac("0.2.0", { signer });
    const server: Server = createServer((request, response) => {
      const file = path.join(release, path.basename(request.url ?? ""));
      if (!existsSync(file)) return void response.writeHead(404).end();
      const bytes = readFileSync(file);
      response.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // First source unreachable → falls back cleanly to second source.
      expect(await newest(["http://127.0.0.1:1", url], undefined, { macApp: true })).toEqual({ version: "0.2.0", source: url });

      process.env.OMG_DOWNLOAD_URL = url;
      const engine = await startEngine({ home: path.join(temp, "mac-home"), installRoot: appPath, verifyCodesign: false });
      const client = new EngineClient({ url: engine.url, token: engine.token });
      expect((await client.run("status", {})).data).toMatchObject({ engineVersion: "0.1.0", desktopRuntime: expect.any(String) });

      const fractions: number[] = [];
      const downloading = (async () => {
        for await (const event of client.events()) {
          if (event.type === "job.progress") {
            const data = event.data as { entry?: string; progress?: { fraction?: number } };
            if (data.entry === "update" && data.progress?.fraction !== undefined) fractions.push(data.progress.fraction);
          }
        }
      })().catch(() => {});

      expect((await client.run("update", { download: true })).text).toContain("Downloaded omg 0.2.0");
      expect(fractions.length).toBeGreaterThan(0);
      expect(fractions.at(-1)).toBe(1);
      expect((await client.run("status", {})).data).toMatchObject({ updateAvailable: "0.2.0", updateDownloaded: "0.2.0" });

      expect((await client.run("update", {})).text).toContain("Updated omg 0.1.0 → 0.2.0");
      await engine.closed;
      void downloading;
      expect(readFileSync(path.join(appPath, "Contents/Resources/omg/VERSION"), "utf8")).toBe("0.2.0\n");
      expect(engine.relaunch).toBe(path.join(appPath, "Contents/MacOS/omg"));
      expect(readdirSync(appDir)).toEqual(["OhMyGame.app"]);
    } finally {
      server.close();
    }
  });

  test("newer release supersedes an older staged download without masking updateAvailable", async () => {
    const appDir = path.join(temp, "supersede-volume");
    const appPath = path.join(appDir, "OhMyGame.app");
    makeApp(appPath, "0.1.0");
    publishMac("0.2.0");
    process.env.OMG_DOWNLOAD_URL = release;
    const engine = await startEngine({ home: path.join(temp, "supersede-home"), installRoot: appPath, verifyCodesign: false });
    try {
      const client = new EngineClient({ url: engine.url, token: engine.token });
      await client.run("update", { download: true });
      expect((await client.run("status", {})).data).toMatchObject({ updateAvailable: "0.2.0", updateDownloaded: "0.2.0" });

      // Publish 0.3.0 while 0.2.0 is still staged: status must expose 0.3.0 as available and not mask it with stale 0.2.0.
      publishMac("0.3.0");
      const checked = (await client.run("update", { check: true })).data as { latest: string; available: boolean; downloaded?: string };
      expect(checked).toMatchObject({ latest: "0.3.0", available: true });
      expect(checked.downloaded).toBeUndefined();
      const status = (await client.run("status", {})).data as { updateAvailable?: string; updateDownloaded?: string };
      expect(status.updateAvailable).toBe("0.3.0");
      expect(status.updateDownloaded).toBeUndefined();

      // Downloading 0.3.0 replaces the stale 0.2.0 staged folder.
      expect((await client.run("update", { download: true })).text).toContain("Downloaded omg 0.3.0");
      expect((await client.run("status", {})).data).toMatchObject({ updateAvailable: "0.3.0", updateDownloaded: "0.3.0" });
    } finally {
      await engine.close();
    }
  });

  test("macOS AppTranslocation, mounted DMG, and read-only locations fail fast before downloading", async () => {
    const translocatedApp = path.join(temp, "AppTranslocation", "uuid", "d", "OhMyGame.app");
    makeApp(translocatedApp, "0.1.0");
    expect(macAppUpdateProblem(translocatedApp)).toMatchObject({ reason: "update_translocated" });

    // stageUpdate fails immediately on AppTranslocation without hitting the HTTP server at all.
    let hits = 0;
    const server: Server = createServer((_req, res) => {
      hits++;
      res.writeHead(500).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await expect(stageUpdate(translocatedApp, url, undefined, undefined, { verifyCodesign: false })).rejects.toMatchObject({
        code: "invalid_input",
        reason: "update_translocated",
      });
      expect(hits).toBe(0);
    } finally {
      server.close();
    }

    if (process.platform !== "win32") {
      const volumes = path.join(temp, "Volumes");
      const dmg = path.join(volumes, "OhMyGame");
      const dmgApp = path.join(dmg, "OhMyGame.app");
      makeApp(dmgApp, "0.1.0");
      symlinkSync("/Applications", path.join(dmg, "Applications"));
      expect(macAppUpdateProblem(dmgApp, { volumesRoot: volumes })).toMatchObject({ reason: "update_read_only" });

      const externalApp = path.join(volumes, "MySSD", "OhMyGame.app");
      makeApp(externalApp, "0.1.0");
      expect(macAppUpdateProblem(externalApp, { volumesRoot: volumes })).toBeUndefined();
    }

    const roApp = path.join(temp, "readonly", "OhMyGame.app");
    makeApp(roApp, "0.1.0");
    expect(
      macAppUpdateProblem(roApp, {
        checkWritable: () => {
          const err = new Error("read-only") as NodeJS.ErrnoException;
          err.code = "EROFS";
          throw err;
        },
      }),
    ).toMatchObject({ reason: "update_read_only" });

    // Non-admin macOS users inside /Applications should be guided to ~/Applications rather than told to move into /Applications.
    const appsProblem = macAppUpdateProblem("/Applications/OhMyGame.app", {
      checkWritable: () => {
        const err = new Error("permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
    });
    expect(appsProblem?.reason).toBe("update_read_only");
    expect(appsProblem?.message).toContain("~/Applications");
  });

  test("hardens exit auto-update against downgrades, cancellation, non-clean shutdowns, sibling staging, payload mismatch, and reconciles failures", async () => {
    // 1. Live disk version check prevents an older engine from downgrading a newer manual install on exit.
    const downgradeDir = path.join(temp, "downgrade-install", "omg");
    const downgradeHome = path.join(temp, "downgrade-home");
    layout(downgradeDir, "0.1.0");
    publish("0.2.0");
    process.env.OMG_DOWNLOAD_URL = release;
    const downgradeEngine = await startEngine({ home: downgradeHome, installRoot: downgradeDir });
    const downgradeClient = new EngineClient({ url: downgradeEngine.url, token: downgradeEngine.token });
    await downgradeClient.run("update", { download: true });
    // Simulate a manual upgrade to 0.3.0 while the 0.1.0 engine is still alive.
    layout(downgradeDir, "0.3.0");
    await downgradeEngine.close("stop");
    expect(readFileSync(path.join(downgradeDir, "lib", "omg", "VERSION"), "utf8")).toBe("0.3.0\n");
    expect(findStaged(downgradeDir)).toBeUndefined();

    // 2. Maintenance and crash shutdown reasons skip installOnExit; --if-update-ready stops only when idle with no open SSE streams.
    const exitDir = path.join(temp, "exit-install", "omg");
    const exitHome = path.join(temp, "exit-home");
    layout(exitDir, "0.1.0");
    publish("0.2.0");
    let exitEngine = await startEngine({ home: exitHome, installRoot: exitDir });
    let exitClient = new EngineClient({ url: exitEngine.url, token: exitEngine.token });
    await exitClient.run("update", { download: true });
    await exitEngine.close("maintenance");
    expect(readFileSync(path.join(exitDir, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");

    exitEngine = await startEngine({ home: exitHome, installRoot: exitDir });
    exitClient = new EngineClient({ url: exitEngine.url, token: exitEngine.token });
    // Keep an SSE stream open: --if-update-ready must keep the engine running.
    const sseAbort = new AbortController();
    let sseOpened!: () => void;
    const opened = new Promise<void>((resolve) => (sseOpened = resolve));
    const sseLoop = (async () => {
      for await (const _event of exitClient.events({ signal: sseAbort.signal, onOpen: sseOpened })) {
        // hold stream open
      }
    })().catch(() => {});
    await opened;
    const kept = await exitClient.run("engine_stop", { ifUpdateReady: true });
    expect(kept.data).toMatchObject({ stopped: false });
    expect(readFileSync(path.join(exitDir, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");

    // Once the SSE stream closes, --if-update-ready stops cleanly and installs the staged update.
    sseAbort.abort();
    await sseLoop;
    const stopped = await exitClient.run("engine_stop", { ifUpdateReady: true });
    expect(stopped.data).toMatchObject({ stopped: true });
    await exitEngine.closed;
    expect(readFileSync(path.join(exitDir, "lib", "omg", "VERSION"), "utf8")).toBe("0.2.0\n");

    // 3. Cancelling an update during a pending metadata fetch never falls through to offline staged installation.
    const cancelDir = path.join(temp, "cancel-install", "omg");
    const cancelHome = path.join(temp, "cancel-home");
    layout(cancelDir, "0.1.0");
    publish("0.2.0");
    let hangNextVersion = false;
    let hungStarted = false;
    let releaseHung!: () => void;
    const hungServer: Server = createServer((req, res) => {
      if (hangNextVersion && (req.url ?? "").endsWith(".version")) {
        hungStarted = true;
        releaseHung = () => res.destroy();
        return;
      }
      const file = path.join(release, path.basename(req.url ?? ""));
      if (!existsSync(file)) return void res.writeHead(404).end();
      const bytes = readFileSync(file);
      res.writeHead(200, { "content-length": bytes.length }).end(bytes);
    });
    await new Promise<void>((resolve) => hungServer.listen(0, "127.0.0.1", resolve));
    try {
      process.env.OMG_DOWNLOAD_URL = `http://127.0.0.1:${(hungServer.address() as AddressInfo).port}`;
      const cancelEngine = await startEngine({ home: cancelHome, installRoot: cancelDir });
      const cancelClient = new EngineClient({ url: cancelEngine.url, token: cancelEngine.token });
      await cancelClient.run("config_set", { key: "update.auto", value: "off" }, { yes: true });
      await cancelClient.run("update", { download: true });
      hangNextVersion = true;
      const startedJob = (await cancelClient.call("update", {}, { wait: 0 })) as { job: { id: string } };
      for (let i = 0; i < 40 && !hungStarted; i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(hungStarted).toBe(true);
      await cancelClient.cancel(startedJob.job.id);
      releaseHung?.();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(readFileSync(path.join(cancelDir, "lib", "omg", "VERSION"), "utf8")).toBe("0.1.0\n");
      await cancelEngine.close("maintenance");
    } finally {
      hungServer.closeAllConnections();
      hungServer.close();
    }

    // 4. Two sibling installations in the same parent directory never clobber each other's staged updates.
    const sharedParent = path.join(temp, "shared-parent");
    const installA = path.join(sharedParent, "omg-a");
    const installB = path.join(sharedParent, "omg-b");
    layout(installA, "0.1.0");
    layout(installB, "0.1.0");
    publish("0.2.0");
    const stagedA = await stageUpdate(installA, release);
    const stagedB = await stageUpdate(installB, release);
    expect(stagedA.folder).not.toBe(stagedB.folder);
    expect(existsSync(stagedA.folder)).toBe(true);
    expect(existsSync(stagedB.folder)).toBe(true);
    expect(findStaged(installA)?.folder).toBe(stagedA.folder);
    expect(findStaged(installB)?.folder).toBe(stagedB.folder);

    // 5. Payload VERSION mismatch (e.g. R2 promotion window) is rejected without touching the install.
    const badRelease = path.join(temp, "bad-release");
    mkdirSync(badRelease, { recursive: true });
    const badStaging = path.join(temp, "bad-staging");
    layout(path.join(badStaging, packageName()), "0.3.0");
    const badArchive = path.join(badRelease, `${packageName()}.tar.gz`);
    execFileSync(TAR, ["-czf", badArchive, "-C", badStaging, packageName()], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const badSha = createHash("sha256").update(readFileSync(badArchive)).digest("hex");
    writeFileSync(`${badArchive}.sha256`, `${badSha}  ${packageName()}.tar.gz\n`);
    writeFileSync(path.join(badRelease, `${packageName()}.version`), "0.2.0\n");
    await expect(stageUpdate(installA, badRelease)).rejects.toThrow("contains version 0.3.0, not 0.2.0");
    // Prior valid staged update for installA must remain intact after a rejected stage attempt.
    expect(findStaged(installA)?.folder).toBe(stagedA.folder);

    // 6. Changing update.url clears stale available state even without a staged download.
    const urlSwitchDir = path.join(temp, "url-switch", "omg");
    const urlSwitchHome = path.join(temp, "url-switch-home");
    layout(urlSwitchDir, "0.1.0");
    publish("0.2.0");
    delete process.env.OMG_DOWNLOAD_URL;
    const urlEngine = await startEngine({ home: urlSwitchHome, installRoot: urlSwitchDir });
    const urlClient = new EngineClient({ url: urlEngine.url, token: urlEngine.token });
    await urlClient.run("config_set", { key: "update.auto", value: "off" }, { yes: true });
    await urlClient.run("config_set", { key: "update.url", value: release }, { yes: true });
    await urlClient.run("update", { check: true });
    expect((await urlClient.run("status", {})).data).toMatchObject({ updateAvailable: "0.2.0" });
    await urlClient.run("config_set", { key: "update.url", value: path.join(temp, "other-source") }, { yes: true });
    expect(((await urlClient.run("status", {})).data as { updateAvailable?: string }).updateAvailable).toBeUndefined();
    await urlEngine.close("maintenance");

    // 7. Pending installer handoff reconciles into updateFailure on next startup if version did not advance, and clears once upgraded.
    const reconcileDir = path.join(temp, "reconcile-install", "omg");
    const reconcileHome = path.join(temp, "reconcile-home");
    layout(reconcileDir, "0.1.0");
    mkdirSync(reconcileHome, { recursive: true });
    writeFileSync(
      path.join(reconcileHome, "update-check.json"),
      JSON.stringify({
        version: 1,
        checkedAt: Date.now(),
        pendingInstall: { version: "0.2.0", fromVersion: "0.1.0", startedAt: Date.now() - 60_000 },
      }),
    );
    const failedReconcile = await startEngine({ home: reconcileHome, installRoot: reconcileDir });
    const failedStatus = (await new EngineClient({ url: failedReconcile.url, token: failedReconcile.token }).run("status", {})).data as {
      updateFailure?: { phase: string; version?: string; reason: string };
    };
    expect(failedStatus.updateFailure).toMatchObject({ phase: "install", version: "0.2.0", reason: "install_incomplete" });
    await failedReconcile.close("maintenance");

    layout(reconcileDir, "0.2.0");
    const okReconcile = await startEngine({ home: reconcileHome, installRoot: reconcileDir });
    const okStatus = (await new EngineClient({ url: okReconcile.url, token: okReconcile.token }).run("status", {})).data as {
      updateFailure?: unknown;
    };
    expect(okStatus.updateFailure).toBeUndefined();
    await okReconcile.close("maintenance");

    // 8. A failed background auto-download records updateFailure and backs off instead of retrying in a tight loop.
    const failDir = path.join(temp, "bg-fail-install", "omg");
    const failHome = path.join(temp, "bg-fail-home");
    layout(failDir, "0.1.0");
    let archiveHits = 0;
    const failServer: Server = createServer((req, res) => {
      if ((req.url ?? "").endsWith(".version")) return void res.writeHead(200).end("0.2.0\n");
      archiveHits++;
      res.writeHead(500).end("boom");
    });
    await new Promise<void>((resolve) => failServer.listen(0, "127.0.0.1", resolve));
    try {
      const failConfig = new Config(failHome);
      failConfig.set("update.url", `http://127.0.0.1:${(failServer.address() as AddressInfo).port}`);
      const prevNoCheck = process.env.OMG_NO_UPDATE_CHECK;
      delete process.env.OMG_NO_UPDATE_CHECK;
      const bgFail = updateEntries({
        config: failConfig,
        root: failDir,
        home: failHome,
        stop: () => {},
        log: () => {},
        others: () => 0,
        relaunch: () => {},
        hold: () => {},
        changed: () => {},
        startupRetryDelaysMs: [60_000],
      });
      try {
        for (let i = 0; i < 40 && !bgFail.failure(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(bgFail.failure()).toMatchObject({ phase: "download", version: "0.2.0" });
        expect(archiveHits).toBe(1);
      } finally {
        bgFail.stop();
        if (prevNoCheck !== undefined) process.env.OMG_NO_UPDATE_CHECK = prevNoCheck;
      }
    } finally {
      failServer.closeAllConnections();
      failServer.close();
    }
  });
});
