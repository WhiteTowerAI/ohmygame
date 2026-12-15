import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import yauzl from "yauzl";

vi.mock("electron", () => ({ app: { quit: vi.fn() }, net: {} }));

import {
  DEFAULT_MIRRORS,
  MAC_SWAP_SCRIPT,
  MoveOver,
  detectCurrentMacApp,
  findInstalledBeta6,
  legacyWindowsUninstaller,
  resolveMacTargetApp,
} from "../src/desktop/move-over.js";
import {
  classifyLegacyPlugins,
  exportLegacyBackupZip,
  moveOver,
  newOmg,
  resolveOmgBinary,
  writeMigrationGuideMarkdown,
  type MoveOverProject,
} from "../src/daemon/move-over.js";
import {
  archiveLegacyItems,
  migrateProjectChats,
  moveProjectCanvas,
  syncProjectMetadata,
} from "../src/daemon/move-over-projects.js";
import { redactReportSecrets } from "../src/daemon/move-over-settings.js";
import { NATIVE_REASONING_ENTRY } from "../src/daemon/conversations.js";
import { conversationMarkdown } from "../src/renderer/conversation-text.js";
import type { Turn } from "../src/shared/contracts.js";
import type { MoveOverState } from "../src/shared/move-over.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "move-over-test-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFile(target: string, content: string | Uint8Array): void {
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function readZipEntries(zipPath: string): Promise<Map<string, Buffer>> {
  const buffer = readFileSync(zipPath);
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (openErr, zip) => {
      if (openErr || !zip) {
        reject(openErr ?? new Error("Failed to open zip"));
        return;
      }
      const entries = new Map<string, Buffer>();
      zip.on("error", reject);
      zip.on("end", () => resolve(entries));
      zip.on("entry", (entry: yauzl.Entry) => {
        if (entry.fileName.endsWith("/")) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) {
            reject(streamErr ?? new Error(`Failed to read ${entry.fileName}`));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

function createFakeOmg(
  dir: string,
  logPath: string,
  options: {
    statusHome?: string;
    failTripoMessage?: string;
  } = {},
): string {
  const scriptPath = path.join(dir, "omg");
  const statusHome = options.statusHome ?? path.join(dir, "omg-home");
  const failTripo = options.failTripoMessage ?? "";
  const providersJson = JSON.stringify({
    ok: true,
    result: {
      data: {
        providers: [
          { id: "openai", set: false, title: "OpenAI" },
          { id: "deepseek", set: true, title: "DeepSeek" },
          { id: "google", set: false, title: "Google" },
          { id: "fal", set: false, title: "fal" },
          { id: "meshy", set: false, title: "Meshy" },
          { id: "tripo", set: false, title: "Tripo" },
          { id: "hyper3d", set: false, title: "Hyper3D" },
          { id: "elevenlabs", set: false, title: "ElevenLabs" },
          { id: "volcengine", set: false, title: "Volcengine" },
          { id: "minimax", set: false, title: "MiniMax" },
        ],
      },
    },
  });

  writeFileSync(
    scriptPath,
    `#!/bin/sh
input=""
case "$*" in
  *"--input -"*) input=$(cat) ;;
esac
printf '%s\\t%s\\t%s\\n' "$PWD" "$*" "$input" >> ${JSON.stringify(logPath)}
case "$*" in
  "status --no-start"*)
    echo '{"ok":false,"error":{"code":"unavailable","message":"The engine is not running"}}'
    exit 1
    ;;
  "status --json")
    echo '{"ok":true,"result":{"data":{"home":${JSON.stringify(statusHome)}}}}'
    ;;
  "setup")
    exit 0
    ;;
  "plugin list"*)
    echo '{"ok":true,"result":{"data":{"plugins":[{"name":"godot"}]}}}'
    ;;
  "provider list"*)
    echo '${providersJson}'
    ;;
  "provider key"*)
    case "$input" in
      *'"provider":"tripo"'*)
        if [ -n ${JSON.stringify(failTripo)} ]; then
          echo '{"ok":false,"error":{"message":${JSON.stringify(failTripo)}}}'
          exit 1
        fi
        ;;
    esac
    echo '{"ok":true,"result":{"data":{}}}'
    ;;
  "plugin config --json --input -"*)
    echo '{"ok":true,"result":{"data":{}}}'
    ;;
  "plugin config "*)
    echo '{"ok":true,"result":{"data":{"keys":{}}}}'
    ;;
  "search-key --json --input -"*)
    echo '{"ok":true,"result":{"data":{}}}'
    ;;
  "search-key "*)
    echo '{"ok":true,"result":{"data":{"keys":{}}}}'
    ;;
  "mcp-server list"*)
    echo '{"ok":true,"result":{"data":{"servers":[{"name":"already_here"}]}}}'
    ;;
  "skill list"*)
    echo '{"ok":true,"result":{"data":{"skills":[{"name":"existing-skill","scope":"global"}]}}}'
    ;;
  init*)
    printf '{"ok":true,"result":{"data":{"root":"%s"}}}\\n' "$PWD"
    ;;
  *)
    echo '{"ok":true,"result":{"data":{}}}'
    ;;
esac
`,
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const PNG_1X1_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9cAAAAASUVORK5CYII=",
  "base64",
);

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function writeRealisticLegacySessions(workspacePath: string, storagePath: string): {
  activeSessionId: string;
  archivedSessionId: string;
} {
  const sessionDir = path.join(storagePath, "session");
  const archivedDir = path.join(sessionDir, "archived");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(archivedDir, { recursive: true });

  // Active session: claude-code model + native reasoning + user image + proposed_plan + tool + final answer.
  const active = SessionManager.create(workspacePath, sessionDir);
  active.appendModelChange("claude-code", "claude-sonnet-4-5");
  active.appendCustomEntry(NATIVE_REASONING_ENTRY, {
    version: 1,
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    level: "high",
  });
  active.appendSessionInfo("Boss Fight Design");
  active.appendMessage({
    role: "user",
    content: [
      { type: "text", text: "Build the boss arena using this mockup" },
      { type: "image", mimeType: "image/png", data: PNG_1X1_BYTES.toString("base64") },
    ],
    timestamp: Date.parse("2026-04-01T10:00:00.000Z"),
  } as never);
  active.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "plan-call-1",
        name: "proposed_plan",
        arguments: { plan: "## Boss Arena Plan\n- Add arena walls\n- Add boss phase 2" },
      },
      {
        type: "toolCall",
        id: "tool-call-1",
        name: "write",
        arguments: { path: "boss.js" },
      },
    ],
    api: "anthropic-messages",
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: Date.parse("2026-04-01T10:00:05.000Z"),
  } as never);
  active.appendMessage({
    role: "toolResult",
    toolCallId: "tool-call-1",
    toolName: "write",
    content: [{ type: "text", text: "Wrote boss.js (42 lines)" }],
    isError: false,
    timestamp: Date.parse("2026-04-01T10:00:06.000Z"),
  } as never);
  active.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Boss arena is ready!" }],
    api: "anthropic-messages",
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    usage: ZERO_USAGE,
    stopReason: "stop",
    timestamp: Date.parse("2026-04-01T10:00:10.000Z"),
  } as never);

  // Archived session: openai Pi model + thinking_level_change.
  const archived = SessionManager.create(workspacePath, archivedDir);
  archived.appendModelChange("openai", "gpt-5");
  archived.appendThinkingLevelChange("medium");
  archived.appendMessage({
    role: "user",
    content: "Old prototype idea",
    timestamp: Date.parse("2026-03-15T08:00:00.000Z"),
  } as never);
  archived.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Here is the old prototype." }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5",
    usage: ZERO_USAGE,
    stopReason: "stop",
    timestamp: Date.parse("2026-03-15T08:00:15.000Z"),
  } as never);

  return {
    activeSessionId: active.getSessionId(),
    archivedSessionId: archived.getSessionId(),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("desktop detection (findInstalledBeta6 & MoveOver)", () => {
  it("macOS: ignores legacy Electron bundle without Contents/MacOS/omg, detects Beta 6 bundle, and honors OMG_APPS_DIR", () => {
    const home = makeTempDir();
    const appsDir = path.join(home, "CustomApps");
    const legacyApp = path.join(appsDir, "OhMyGame.app");
    writeFile(path.join(legacyApp, "Contents", "MacOS", "OhMyGame"), "legacy-electron");

    const hostHasBeta6 = existsSync("/Applications/OhMyGame.app/Contents/MacOS/omg");
    const legacyResult = findInstalledBeta6(home, "darwin", { OMG_APPS_DIR: appsDir });
    expect(legacyResult?.appPath).not.toBe(legacyApp);
    if (!hostHasBeta6) {
      expect(legacyResult).toBeUndefined();
      const ready = new MoveOver(home, "darwin", { OMG_APPS_DIR: appsDir });
      expect(ready.state()).toEqual({ status: "ready" });
      expect(ready.installed()).toBe(false);
    }

    // Adding Beta 6's Contents/MacOS/omg inside ~/Applications is detected when OMG_APPS_DIR has only legacy.
    const homeApp = path.join(home, "Applications", "OhMyGame.app");
    const homeOmg = path.join(homeApp, "Contents", "MacOS", "omg");
    writeFile(homeOmg, "beta6-home");
    if (!hostHasBeta6) {
      expect(findInstalledBeta6(home, "darwin", {})).toEqual({ appPath: homeApp, omgPath: homeOmg });
    }

    // Adding Contents/MacOS/omg inside OMG_APPS_DIR takes precedence over both /Applications and ~/Applications.
    const customOmg = path.join(legacyApp, "Contents", "MacOS", "omg");
    writeFile(customOmg, "beta6-custom");
    expect(findInstalledBeta6(home, "darwin", { OMG_APPS_DIR: appsDir })).toEqual({
      appPath: legacyApp,
      omgPath: customOmg,
    });
    const detected = new MoveOver(home, "darwin", { OMG_APPS_DIR: appsDir });
    expect(detected.state()).toEqual({
      status: "installed",
      appPath: legacyApp,
      omgPath: customOmg,
      staged: false,
    });
    expect(detected.appPath()).toBe(legacyApp);
    expect(detected.omgPath()).toBe(customOmg);
    expect(detected.installed()).toBe(true);
  });

  it("Windows: prefers primary NSIS install over install.ps1 fallback and requires both desktop and cli binaries", () => {
    const home = makeTempDir();
    const localAppData = path.join(home, "LocalAppData");
    const env = { LOCALAPPDATA: localAppData };

    expect(findInstalledBeta6(home, "win32", env)).toBeUndefined();
    expect(new MoveOver(home, "win32", env).state()).toEqual({ status: "ready" });

    // Only desktop exe without omg.exe is not considered installed.
    const ps1App = path.join(localAppData, "omg", "bin", "omg-desktop.exe");
    const ps1Omg = path.join(localAppData, "omg", "bin", "omg.exe");
    writeFile(ps1App, "desktop");
    expect(findInstalledBeta6(home, "win32", env)).toBeUndefined();

    // Complete install.ps1 fallback is detected.
    writeFile(ps1Omg, "cli");
    expect(findInstalledBeta6(home, "win32", env)).toEqual({ appPath: ps1App, omgPath: ps1Omg });

    // Primary NSIS install takes priority once present.
    const nsisApp = path.join(localAppData, "OhMyGame", "ohmygame-desktop.exe");
    const nsisOmg = path.join(localAppData, "OhMyGame", "bin", "omg.exe");
    writeFile(nsisApp, "nsis-desktop");
    writeFile(nsisOmg, "nsis-cli");
    expect(findInstalledBeta6(home, "win32", env)).toEqual({ appPath: nsisApp, omgPath: nsisOmg });
    expect(new MoveOver(home, "win32", env).state()).toEqual({
      status: "installed",
      appPath: nsisApp,
      omgPath: nsisOmg,
      staged: false,
    });
  });

  it("Linux: returns unsupported and install() is a no-op", async () => {
    const home = makeTempDir();
    const fetcher = vi.fn<typeof fetch>();
    expect(findInstalledBeta6(home, "linux", {})).toBeUndefined();

    const linux = new MoveOver(home, "linux", {}, { fetcher });
    expect(linux.state()).toEqual({ status: "unsupported" });
    await linux.install();
    expect(linux.state()).toEqual({ status: "unsupported" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("direct download, failover, staging, NSIS & macOS atomic swap", () => {
  it("macOS install() fails over from bad SHA-256 mirror to second mirror, stages bundle, and open() stops + spawns MAC_SWAP_SCRIPT + quits", async () => {
    const home = makeTempDir();
    const stagingBase = path.join(home, "staging");
    const targetApp = path.join(home, "TargetApps", "OhMyGame.app");
    const binDir = path.join(home, ".local", "bin");
    mkdirSync(path.dirname(targetApp), { recursive: true });

    const archiveBytes = Buffer.from("fake-tar-gz-payload-beta6");
    const validSha = sha256Hex(archiveBytes);
    const badSha = "0".repeat(64);
    const requestedUrls: string[] = [];

    const fetcher: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/omg-darwin-arm64.version")) {
        return new Response("0.0.0-beta.6\n", { status: 200 });
      }
      if (url.endsWith("/OhMyGame-0.0.0-beta.6-arm64.app.tar.gz")) {
        return new Response(archiveBytes, { status: 200 });
      }
      if (url === "https://r2.example.test/latest/OhMyGame-0.0.0-beta.6-arm64.app.tar.gz.sha256") {
        return new Response(`${badSha}  OhMyGame-0.0.0-beta.6-arm64.app.tar.gz\n`, { status: 200 });
      }
      if (url === "https://gh.example.test/latest/OhMyGame-0.0.0-beta.6-arm64.app.tar.gz.sha256") {
        return new Response(`${validSha}  OhMyGame-0.0.0-beta.6-arm64.app.tar.gz\n`, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const runCalls: Array<{ cmd: string; args: string[]; timeoutMs?: number }> = [];
    const run = vi.fn(async (cmd: string, args: string[], opts?: { timeoutMs?: number }) => {
      runCalls.push({ cmd, args, timeoutMs: opts?.timeoutMs });
      if (cmd === "/usr/bin/tar") {
        const destDir = args[args.indexOf("-C") + 1]!;
        writeFile(path.join(destDir, "OhMyGame.app", "Contents", "MacOS", "omg"), "#!/bin/sh\n");
      }
    });
    const spawnDetached = vi.fn();
    const quit = vi.fn();

    const mover = new MoveOver(
      home,
      "darwin",
      { OMG_BIN_DIR: binDir },
      {
        mirrors: ["https://r2.example.test/latest", "https://gh.example.test/latest"],
        arch: "arm64",
        fetcher,
        run,
        spawnDetached,
        currentAppPath: targetApp,
        stagingBase,
        quit,
        pid: 42424,
      },
    );

    const states: MoveOverState[] = [];
    mover.subscribe((s) => states.push(s));

    await mover.install();

    // First mirror failed SHA-256 verification and failed over to second mirror.
    expect(DEFAULT_MIRRORS.length).toBe(2);
    expect(requestedUrls.some((u) => u.startsWith("https://r2.example.test/"))).toBe(true);
    expect(requestedUrls.some((u) => u.startsWith("https://gh.example.test/"))).toBe(true);
    expect(states.some((s) => s.status === "installing" && s.phase === "downloading")).toBe(true);
    expect(
      states.some(
        (s) =>
          s.status === "installing" &&
          s.phase === "downloading" &&
          s.receivedBytes === archiveBytes.byteLength &&
          s.totalBytes === archiveBytes.byteLength,
      ),
    ).toBe(true);
    expect(states.some((s) => s.status === "installing" && s.phase === "verifying")).toBe(true);
    expect(states.some((s) => s.status === "installing" && s.phase === "installing")).toBe(true);

    const finalState = mover.state();
    expect(finalState.status).toBe("installed");
    if (finalState.status !== "installed") throw new Error("Expected installed state");
    expect(finalState.staged).toBe(true);
    const stagingDir = path.dirname(finalState.appPath);
    expect(path.basename(stagingDir).startsWith("ohmygame-upgrade-")).toBe(true);
    expect(finalState.omgPath).toBe(path.join(finalState.appPath, "Contents", "MacOS", "omg"));
    // Tarball archive was removed after extraction.
    expect(existsSync(path.join(stagingDir, "OhMyGame-0.0.0-beta.6-arm64.app.tar.gz"))).toBe(false);

    // Calling open(setupAgents) stops the staged engine, sanitizes setup targets, spawns detached swap script, and quits.
    await mover.open(["claude", "codex", "claude", "invalid;evil"]);
    expect(runCalls.at(-1)).toEqual({
      cmd: finalState.omgPath,
      args: ["stop", "--no-start"],
      timeoutMs: 10_000,
    });
    expect(spawnDetached).toHaveBeenCalledWith("/bin/sh", [
      "-c",
      MAC_SWAP_SCRIPT,
      "omg-swap",
      "42424",
      finalState.appPath,
      targetApp,
      stagingDir,
      binDir,
      "claude codex",
    ]);
    await vi.waitFor(() => {
      expect(quit).toHaveBeenCalledTimes(1);
    });

    // dispose() cleans up a staged bundle & stops its engine when quitting without opening Beta 6.
    const deferred = new MoveOver(
      home,
      "darwin",
      { OMG_BIN_DIR: binDir },
      { mirrors: ["https://gh.example.test/latest"], arch: "arm64", fetcher, run, spawnDetached, currentAppPath: targetApp, stagingBase, quit },
    );
    await deferred.install();
    const deferredState = deferred.state();
    expect(deferredState.status).toBe("installed");
    if (deferredState.status !== "installed") throw new Error("Expected staged install");
    const deferredStagingDir = path.dirname(deferredState.appPath);
    expect(existsSync(deferredStagingDir)).toBe(true);
    await deferred.dispose();
    expect(existsSync(deferredStagingDir)).toBe(false);
    expect(runCalls.at(-1)).toEqual({
      cmd: deferredState.omgPath,
      args: ["stop", "--no-start"],
      timeoutMs: 5_000,
    });
  });

  it("resolveMacTargetApp handles writable in-place .app, AppTranslocation fallback, and OMG_APPS_DIR override", () => {
    const home = makeTempDir();
    const writableDir = path.join(home, "WritableApps");
    mkdirSync(writableDir, { recursive: true });
    const inPlaceApp = path.join(writableDir, "OhMyGame.app");
    const fallbackApp = path.join(home, "Applications", "OhMyGame.app");

    expect(resolveMacTargetApp(inPlaceApp, home, {})).toBe(inPlaceApp);
    expect(
      resolveMacTargetApp("/private/var/folders/aa/bb/AppTranslocation/1234/d/OhMyGame.app", home, {}),
    ).toBe(fallbackApp);
    expect(resolveMacTargetApp(path.join(home, "missing-parent", "OhMyGame.app"), home, {})).toBe(fallbackApp);

    const overrideDir = path.join(home, "OverrideApps");
    expect(resolveMacTargetApp(inPlaceApp, home, { OMG_APPS_DIR: overrideDir })).toBe(
      path.join(overrideDir, "OhMyGame.app"),
    );

    expect(detectCurrentMacApp("/Applications/OhMyGame.app/Contents/MacOS/OhMyGame")).toBe(
      "/Applications/OhMyGame.app",
    );
    expect(detectCurrentMacApp("/Users/dev/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "MAC_SWAP_SCRIPT passes sh -n and executes atomic swap, symlink update, rollback, and bundle ID check safely",
    () => {
      // 1. Validate exact production script syntax without executing it.
      execFileSync("/bin/sh", ["-n", "-c", MAC_SWAP_SCRIPT]);
      expect(MAC_SWAP_SCRIPT.endsWith('/usr/bin/open -n "$3"')).toBe(true);

      // Replace only the final `/usr/bin/open -n "$3"` with a marker file write so macOS LaunchServices is never triggered.
      const safeScript = MAC_SWAP_SCRIPT.replace(
        /\/usr\/bin\/open -n "\$3"$/,
        'printf "%s\\n" "$3" > "$OMG_TEST_OPEN_LOG"',
      );
      expect(safeScript).not.toContain("/usr/bin/open");

      // Obtain a guaranteed-exited PID so the wait loop finishes immediately.
      const deadPid = execFileSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).trim();

      const validPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.ohmygame.desktop</string></dict></plist>
`;

      // Case A: Happy-path atomic swap + CLI symlink create/update + staging cleanup.
      const rootA = makeTempDir();
      const targetA = path.join(rootA, "Apps", "OhMyGame.app");
      const stagingDirA = path.join(rootA, "ohmygame-upgrade-a");
      const stagedAppA = path.join(stagingDirA, "OhMyGame.app");
      const binDirA = path.join(rootA, "bin");
      const openLogA = path.join(rootA, "opened.log");

      writeFile(path.join(targetA, "Contents", "Resources", "legacy.txt"), "v5");
      writeFile(path.join(stagedAppA, "Contents", "Info.plist"), validPlist);
      writeFile(path.join(stagedAppA, "Contents", "MacOS", "omg"), "beta6-bin");
      mkdirSync(binDirA, { recursive: true });
      symlinkSync("/old/OhMyGame.app/Contents/MacOS/omg", path.join(binDirA, "ohmygame"));

      execFileSync("/bin/sh", ["-c", safeScript, "omg-swap", deadPid, stagedAppA, targetA, stagingDirA, binDirA], {
        env: { ...process.env, OMG_TEST_OPEN_LOG: openLogA },
      });

      expect(readFileSync(path.join(targetA, "Contents", "MacOS", "omg"), "utf8")).toBe("beta6-bin");
      expect(existsSync(path.join(targetA, "Contents", "Resources", "legacy.txt"))).toBe(false);
      expect(existsSync(stagingDirA)).toBe(false);
      expect(readlinkSync(path.join(binDirA, "omg"))).toBe(path.join(targetA, "Contents", "MacOS", "omg"));
      expect(readlinkSync(path.join(binDirA, "ohmygame"))).toBe(path.join(targetA, "Contents", "MacOS", "omg"));
      expect(readFileSync(openLogA, "utf8").trim()).toBe(targetA);

      // Case B: Does not clobber an unrelated binary file or unrelated symlink in binDir.
      const rootB = makeTempDir();
      const targetB = path.join(rootB, "Apps", "OhMyGame.app");
      const stagingDirB = path.join(rootB, "ohmygame-upgrade-b");
      const stagedAppB = path.join(stagingDirB, "OhMyGame.app");
      const binDirB = path.join(rootB, "bin");
      const openLogB = path.join(rootB, "opened.log");

      writeFile(path.join(stagedAppB, "Contents", "Info.plist"), validPlist);
      writeFile(path.join(stagedAppB, "Contents", "MacOS", "omg"), "beta6-bin");
      writeFile(path.join(binDirB, "omg"), "custom-user-binary");
      symlinkSync("/usr/local/bin/unrelated-tool", path.join(binDirB, "ohmygame"));

      execFileSync("/bin/sh", ["-c", safeScript, "omg-swap", deadPid, stagedAppB, targetB, stagingDirB, binDirB], {
        env: { ...process.env, OMG_TEST_OPEN_LOG: openLogB },
      });

      expect(lstatSync(path.join(binDirB, "omg")).isSymbolicLink()).toBe(false);
      expect(readFileSync(path.join(binDirB, "omg"), "utf8")).toBe("custom-user-binary");
      expect(readlinkSync(path.join(binDirB, "ohmygame"))).toBe("/usr/local/bin/unrelated-tool");

      // Case C: Rollback restores original target if moving the staged bundle fails.
      const rootC = makeTempDir();
      const targetC = path.join(rootC, "Apps", "OhMyGame.app");
      const missingStagedC = path.join(rootC, "ohmygame-upgrade-c", "DoesNotExist.app");
      const openLogC = path.join(rootC, "opened.log");
      writeFile(path.join(targetC, "Contents", "Resources", "keep.txt"), "intact");

      expect(() =>
        execFileSync(
          "/bin/sh",
          ["-c", safeScript, "omg-swap", deadPid, missingStagedC, targetC, path.dirname(missingStagedC), ""],
          { env: { ...process.env, OMG_TEST_OPEN_LOG: openLogC }, stdio: "pipe" },
        ),
      ).toThrow();
      expect(readFileSync(path.join(targetC, "Contents", "Resources", "keep.txt"), "utf8")).toBe("intact");
      expect(existsSync(openLogC)).toBe(false);

      // Case D: Rejects wrong CFBundleIdentifier on macOS when /usr/bin/defaults is available.
      if (existsSync("/usr/bin/defaults")) {
        const rootD = makeTempDir();
        const targetD = path.join(rootD, "Apps", "OhMyGame.app");
        const stagingDirD = path.join(rootD, "ohmygame-upgrade-d");
        const stagedAppD = path.join(stagingDirD, "OhMyGame.app");
        const openLogD = path.join(rootD, "opened.log");
        writeFile(path.join(targetD, "Contents", "Resources", "keep.txt"), "safe");
        writeFile(
          path.join(stagedAppD, "Contents", "Info.plist"),
          validPlist.replace("ai.ohmygame.desktop", "com.example.wrong"),
        );

        expect(() =>
          execFileSync("/bin/sh", ["-c", safeScript, "omg-swap", deadPid, stagedAppD, targetD, stagingDirD, ""], {
            env: { ...process.env, OMG_TEST_OPEN_LOG: openLogD },
            stdio: "pipe",
          }),
        ).toThrow();
        expect(readFileSync(path.join(targetD, "Contents", "Resources", "keep.txt"), "utf8")).toBe("safe");
      }
    },
  );

  it("Windows install() verifies .version + .exe + .sha256, runs setup.exe /S, detects NSIS binary, and cleans temp dir", async () => {
    const home = makeTempDir();
    const localAppData = path.join(home, "LocalAppData");
    const stagingBase = path.join(home, "staging");
    const setupBytes = Buffer.from("fake-nsis-installer-payload");
    const setupSha = sha256Hex(setupBytes);

    const fetcher: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/omg-win32-x64.version")) return new Response("0.0.0-beta.6", { status: 200 });
      if (url.endsWith("/OhMyGame-0.0.0-beta.6-win-x64-setup.exe")) return new Response(setupBytes, { status: 200 });
      if (url.endsWith("/OhMyGame-0.0.0-beta.6-win-x64-setup.exe.sha256")) {
        return new Response(`${setupSha}  OhMyGame-0.0.0-beta.6-win-x64-setup.exe`, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const nsisApp = path.join(localAppData, "OhMyGame", "ohmygame-desktop.exe");
    const nsisOmg = path.join(localAppData, "OhMyGame", "bin", "omg.exe");
    let capturedWorkDir = "";

    const run = vi.fn(async (cmd: string, args: string[], opts?: { timeoutMs?: number }) => {
      expect(path.basename(cmd)).toBe("OhMyGame-0.0.0-beta.6-win-x64-setup.exe");
      expect(args).toEqual(["/S"]);
      expect(opts?.timeoutMs).toBe(300_000);
      expect(existsSync(cmd)).toBe(true);
      capturedWorkDir = path.dirname(cmd);
      // Simulate silent NSIS installer populating %LOCALAPPDATA%\OhMyGame.
      writeFile(nsisApp, "desktop-exe");
      writeFile(nsisOmg, "cli-exe");
    });

    const win = new MoveOver(
      home,
      "win32",
      { LOCALAPPDATA: localAppData },
      {
        mirrors: ["https://r2.example.test/latest"],
        fetcher,
        run,
        stagingBase,
      },
    );

    await win.install();
    expect(run).toHaveBeenCalledTimes(1);
    expect(capturedWorkDir).not.toBe("");
    expect(existsSync(capturedWorkDir)).toBe(false);
    expect(win.state()).toEqual({
      status: "installed",
      appPath: nsisApp,
      omgPath: nsisOmg,
      staged: false,
    });
  });
});

describe("Windows legacy uninstall", () => {
  it("open() starts the new app, then uninstalls this per-user install once it exits, keeping shortcuts", async () => {
    const home = makeTempDir();
    const localAppData = path.join(home, "LocalAppData");
    const legacyDir = path.join(localAppData, "Programs", "OhMyGame");
    const uninstaller = path.join(legacyDir, "Uninstall OhMyGame.exe");
    writeFile(uninstaller, "uninstaller");
    const nsisApp = path.join(localAppData, "OhMyGame", "ohmygame-desktop.exe");
    const nsisOmg = path.join(localAppData, "OhMyGame", "bin", "omg.exe");
    writeFile(nsisApp, "desktop-exe");
    writeFile(nsisOmg, "cli-exe");
    const spawnDetached = vi.fn();
    const quit = vi.fn();
    const mover = new MoveOver(
      home,
      "win32",
      { LOCALAPPDATA: localAppData },
      { spawnDetached, quit, pid: 4242, execPath: path.join(legacyDir, "OhMyGame.exe") },
    );

    await mover.open();
    expect(spawnDetached).toHaveBeenCalledTimes(2);
    expect(spawnDetached.mock.calls[0]).toEqual([nsisApp, []]);
    const [command, args] = spawnDetached.mock.calls[1] as [string, string[]];
    expect(command).toBe("cmd.exe");
    expect(args.slice(0, 6)).toEqual(["/d", "/c", "start", '""', "/b", "powershell.exe"]);
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    expect(script).toContain("Wait-Process -Id 4242");
    expect(script).toContain("Win32_Process");
    expect(script).toContain(`Copy-Item -LiteralPath '${uninstaller}'`);
    expect(script).toContain(`$dir = '${legacyDir}'`);
    expect(script).toContain("-ArgumentList ('/S /currentuser --keep-shortcuts _?=' + $dir)");
    expect(script).not.toContain("--updated");
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(quit).toHaveBeenCalledTimes(1);

    const beta6 = { appPath: nsisApp, omgPath: nsisOmg };
    const env = { LOCALAPPDATA: localAppData };
    // An all-users install (outside %LOCALAPPDATA%) would need admin rights: left alone.
    const machineDir = path.join(home, "Program Files", "OhMyGame");
    writeFile(path.join(machineDir, "Uninstall OhMyGame.exe"), "uninstaller");
    expect(legacyWindowsUninstaller(path.join(machineDir, "OhMyGame.exe"), beta6, home, env)).toBeUndefined();
    // Never when this app sits in the new app's folder: its uninstaller would remove the new app.
    writeFile(path.join(localAppData, "OhMyGame", "Uninstall OhMyGame.exe"), "uninstaller");
    expect(legacyWindowsUninstaller(path.join(localAppData, "OhMyGame", "OhMyGame.exe"), beta6, home, env)).toBeUndefined();
    // A development run has no uninstaller next to it.
    expect(legacyWindowsUninstaller(path.join(home, "dev", "electron.exe"), beta6, home, env)).toBeUndefined();
  });
});

describe("resolveOmgBinary security boundary", () => {
  it("accepts standard install paths and staged <tmpdir>/ohmygame-upgrade-* binaries, and rejects everything else", () => {
    const home = makeTempDir();
    const appsDir = path.join(home, "Apps");
    const macStd = path.join(appsDir, "OhMyGame.app", "Contents", "MacOS", "omg");
    writeFile(macStd, "mac-std");

    // Standard macOS OMG_APPS_DIR path + default lookup when requestedPath is undefined.
    expect(resolveOmgBinary(macStd, home, "darwin", { OMG_APPS_DIR: appsDir })).toBe(macStd);
    expect(resolveOmgBinary(undefined, home, "darwin", { OMG_APPS_DIR: appsDir })).toBe(macStd);
    expect(newOmg(home, "darwin", { OMG_APPS_DIR: appsDir })).toBe(macStd);

    // Standard Windows NSIS & fallback paths.
    const localAppData = path.join(home, "LocalAppData");
    const winStd = path.join(localAppData, "OhMyGame", "bin", "omg.exe");
    writeFile(winStd, "win-std");
    expect(resolveOmgBinary(winStd, home, "win32", { LOCALAPPDATA: localAppData })).toBe(winStd);

    // Standard Linux XDG_DATA_HOME path.
    const xdgData = path.join(home, "xdg-data");
    const linuxStd = path.join(xdgData, "omg", "bin", "omg");
    writeFile(linuxStd, "linux-std");
    expect(resolveOmgBinary(linuxStd, home, "linux", { XDG_DATA_HOME: xdgData })).toBe(linuxStd);

    // Staged binary inside <tmpdir>/ohmygame-upgrade-*/OhMyGame.app/Contents/MacOS/omg.
    const stagedDir = makeTempDir("ohmygame-upgrade-");
    const stagedOmg = path.join(stagedDir, "OhMyGame.app", "Contents", "MacOS", "omg");
    writeFile(stagedOmg, "staged-omg");
    expect(resolveOmgBinary(stagedOmg, home, "darwin", { OMG_APPS_DIR: appsDir })).toBe(stagedOmg);

    // Reject arbitrary binary outside standard/staging paths even if named `omg`.
    const arbitraryOmg = path.join(home, "evil", "omg");
    writeFile(arbitraryOmg, "evil");
    expect(resolveOmgBinary(arbitraryOmg, home, "darwin", { OMG_APPS_DIR: appsDir })).toBeUndefined();

    // Reject directory named `omg` inside staging dir.
    const dirNamedOmg = path.join(stagedDir, "dir-case", "omg");
    mkdirSync(dirNamedOmg, { recursive: true });
    expect(resolveOmgBinary(dirNamedOmg, home, "darwin", { OMG_APPS_DIR: appsDir })).toBeUndefined();

    // Reject wrong basenames (both inside staging dir and system binaries like /bin/sh).
    const wrongName = path.join(stagedDir, "not-omg");
    writeFile(wrongName, "nope");
    expect(resolveOmgBinary(wrongName, home, "darwin", { OMG_APPS_DIR: appsDir })).toBeUndefined();
    if (process.platform !== "win32") {
      expect(resolveOmgBinary("/bin/sh", home, "darwin", { OMG_APPS_DIR: appsDir })).toBeUndefined();
      // Reject a symlink named `omg` inside staging dir whose real target has a different basename.
      const sneakyLink = path.join(stagedDir, "sneaky", "omg");
      mkdirSync(path.dirname(sneakyLink), { recursive: true });
      symlinkSync("/bin/sh", sneakyLink);
      expect(resolveOmgBinary(sneakyLink, home, "darwin", { OMG_APPS_DIR: appsDir })).toBeUndefined();
    }
  });
});

describe("canvas documents (PR #1676), project metadata & shares", () => {
  it("exports canvas documents collision-safely, rewrites links and board nodes, updates ohmygame.json, and migrates publication to share.json", async () => {
    const root = makeTempDir();

    // Pre-existing docs/game-design.md forces collision-safe naming (`game-design-2.md`).
    writeFile(path.join(root, "docs", "game-design.md"), "existing user doc");
    writeFile(
      path.join(root, "canvas", "index.json"),
      JSON.stringify({
        version: 2,
        activeBoardId: "board-1",
        mainDocumentId: "doc-main",
        documents: [
          { id: "doc-main", title: "Game Design" },
          { id: "doc-enemies", title: "Enemy Notes" },
        ],
      }),
    );
    writeFile(
      path.join(root, "canvas", "documents", "doc-main.md"),
      "# Hero\n![hero](../../assets/hero.png)\n[ref](../../docs/ref.md)\n",
    );
    writeFile(path.join(root, "canvas", "documents", "doc-enemies.md"), "![boss](../../assets/boss.png)\n");
    writeFile(
      path.join(root, "canvas", "boards", "board-1.json"),
      JSON.stringify({
        nodes: [
          { id: "n1", type: "document", data: { documentId: "doc-main", title: "Game Design" } },
          { id: "n2", type: "document", documentId: "doc-enemies", data: { title: "Enemy Notes" } },
          { id: "n3", type: "sticky", data: { text: "keep me" } },
        ],
      }),
    );
    // Game's own file under canvas/ must remain untouched.
    writeFile(path.join(root, "canvas", "renderer.js"), "export function draw() {}");

    const { designDoc } = await moveProjectCanvas(root, true);
    expect(designDoc).toBe("docs/game-design-2.md");

    // Existing doc was not overwritten; migrated docs exist with adjusted relative link depth.
    expect(readFileSync(path.join(root, "docs", "game-design.md"), "utf8")).toBe("existing user doc");
    expect(readFileSync(path.join(root, "docs", "game-design-2.md"), "utf8")).toBe(
      "# Hero\n![hero](../assets/hero.png)\n[ref](../docs/ref.md)\n",
    );
    expect(readFileSync(path.join(root, "docs", "enemy-notes.md"), "utf8")).toBe("![boss](../assets/boss.png)\n");

    // .ohmygame/canvas/index.json has documents/mainDocumentId stripped; no .ohmygame/canvas/documents/.
    const migratedIndex = JSON.parse(readFileSync(path.join(root, ".ohmygame", "canvas", "index.json"), "utf8"));
    expect(migratedIndex).toEqual({ version: 2, activeBoardId: "board-1" });
    expect(existsSync(path.join(root, ".ohmygame", "canvas", "documents"))).toBe(false);

    // Board document nodes are rewritten from documentId -> data.path.
    const migratedBoard = JSON.parse(
      readFileSync(path.join(root, ".ohmygame", "canvas", "boards", "board-1.json"), "utf8"),
    );
    expect(migratedBoard.nodes).toEqual([
      { id: "n1", type: "document", data: { title: "Game Design", path: "docs/game-design-2.md" } },
      { id: "n2", type: "document", data: { title: "Enemy Notes", path: "docs/enemy-notes.md" } },
      { id: "n3", type: "sticky", data: { text: "keep me" } },
    ]);

    // Original design files were moved away, while the game's own canvas/renderer.js stayed intact.
    expect(existsSync(path.join(root, "canvas", "index.json"))).toBe(false);
    expect(readFileSync(path.join(root, "canvas", "renderer.js"), "utf8")).toBe("export function draw() {}");

    // Metadata & publication sync.
    writeFile(path.join(root, ".ohmygame", "cover.webp"), "cover-bytes");
    writeFile(path.join(root, ".ohmygame", "logo.webp"), "logo-bytes");
    writeFile(
      path.join(root, "ohmygame.json"),
      JSON.stringify({ plugins: ["ohmygame/unreal-engine", "ohmygame/godot", "custom-helper"] }),
    );

    const longName = "A".repeat(75);
    const project: MoveOverProject = {
      id: "proj-meta",
      name: longName,
      type: "general",
      workspacePath: root,
      appearance: { logo: true, icon: "gamepad", tone: 2 },
      publication: {
        gameId: "game-42",
        deploymentId: "dep-1",
        playUrl: "https://play.ohmygame.ai/g/game-42",
        pageUrl: "https://ohmygame.ai/games/slime-hop",
        publishedAt: "2026-04-02T12:00:00.000Z",
        title: "Slime Hop",
        description: "Bounce around!",
        name: "slime-hop",
      },
    };

    // Without publisherId, share.json is skipped so Beta 6 never gets an unassociatable record.
    const officialPluginsNoPub = await syncProjectMetadata(root, project, designDoc, {
      cloudUrl: "https://cloud.example.test/",
    });
    expect(officialPluginsNoPub).toEqual(["unreal", "godot"]);
    const sharePath = path.join(root, ".ohmygame", "share.json");
    expect(existsSync(sharePath)).toBe(false);

    // With publisherId, share.json is written cleanly.
    await syncProjectMetadata(root, project, designDoc, {
      cloudUrl: "https://cloud.example.test/",
      publisherId: "user-uuid-123",
    });

    const manifest = JSON.parse(readFileSync(path.join(root, "ohmygame.json"), "utf8"));
    expect(manifest.title).toBe("A".repeat(60));
    expect(manifest.title.length).toBeLessThanOrEqual(60);
    expect(manifest.design).toBe("docs/game-design-2.md");
    expect(manifest.cover).toBe(".ohmygame/cover.webp");
    expect(manifest.icon).toBe(".ohmygame/logo.webp");
    expect(manifest.symbol).toEqual({ icon: "gamepad", tone: 2 });
    expect(manifest.plugins).toEqual(["unreal", "godot", "custom-helper"]);

    expect(JSON.parse(readFileSync(sharePath, "utf8"))).toEqual({
      version: 1,
      cloud: "https://cloud.example.test",
      publisherId: "user-uuid-123",
      gameId: "game-42",
      title: "Slime Hop",
      description: "Bounce around!",
      name: "slime-hop",
      url: "https://ohmygame.ai/games/slime-hop",
      sharedAt: "2026-04-02T12:00:00.000Z",
    });

    // Legacy object plugins with no mapped official plugins are removed so Beta 6 `plugin star` never conflicts.
    const legacyObjRoot = makeTempDir();
    writeFile(path.join(legacyObjRoot, "ohmygame.json"), JSON.stringify({ plugins: { "ohmygame/openai": "1.0.0", "thirdparty/x": "1.0.0" } }));
    await syncProjectMetadata(legacyObjRoot, { id: "p-obj", name: "Legacy Obj", type: "general", workspacePath: legacyObjRoot });
    expect(JSON.parse(readFileSync(path.join(legacyObjRoot, "ohmygame.json"), "utf8"))).not.toHaveProperty("plugins");

    // Existing .ohmygame/share.json must never be overwritten.
    writeFile(sharePath, JSON.stringify({ version: 1, gameId: "already-there", url: "https://keep.test" }));
    await syncProjectMetadata(root, project, designDoc, { publisherId: "user-uuid-123" });
    expect(JSON.parse(readFileSync(sharePath, "utf8"))).toEqual({
      version: 1,
      gameId: "already-there",
      url: "https://keep.test",
    });
  });
});

describe("native conversation migration", () => {
  it("migrates active and archived Pi sessions with decoded images, tool calls, plans, model/effort, handoff, and idempotency", async () => {
    const dir = makeTempDir();
    const workspacePath = path.join(dir, "workspace");
    const storagePath = path.join(dir, "storage");
    const targetRoot = path.join(dir, "target");
    mkdirSync(workspacePath, { recursive: true });
    mkdirSync(targetRoot, { recursive: true });

    const { activeSessionId, archivedSessionId } = writeRealisticLegacySessions(workspacePath, storagePath);
    const project: MoveOverProject = {
      id: "proj-chats",
      name: "Boss Arena",
      type: "general",
      workspacePath,
      storagePath,
    };

    const first = await migrateProjectChats(project, targetRoot);
    expect(first).toEqual({ migrated: 2, failed: [] });

    const activeChatId = createHash("sha256").update(activeSessionId).digest("hex").slice(0, 16);
    const archivedChatId = createHash("sha256").update(archivedSessionId).digest("hex").slice(0, 16);
    expect(activeChatId).toMatch(/^[a-z0-9]{16}$/);
    expect(archivedChatId).toMatch(/^[a-z0-9]{16}$/);

    // Verify active chat log.
    const activeChatPath = path.join(targetRoot, ".ohmygame", "chats", `${activeChatId}.jsonl`);
    const activeLines = readFileSync(activeChatPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const activeMeta = activeLines[0].meta;
    expect(activeMeta.version).toBe(1);
    expect(activeMeta.id).toBe(activeChatId);
    expect(activeMeta.agent).toBe("claude");
    expect(activeMeta.model).toBe("claude-sonnet-4-5");
    expect(activeMeta.effort).toBe("high");
    expect(activeMeta.title).toBe("Boss Fight Design");
    expect(activeMeta.archived).toBeUndefined();
    expect(activeMeta.handoff).toContain("Person: Build the boss arena using this mockup");
    expect(activeMeta.handoff).toContain("Agent: Boss arena is ready!");

    const activeItems = activeLines.slice(1).map((entry) => entry.item);
    const userItem = activeItems.find((item) => item.kind === "user");
    expect(userItem?.text).toBe("Build the boss arena using this mockup");
    expect(userItem?.images).toEqual([`.ohmygame/chats/${activeChatId}/1.png`]);
    const savedImage = readFileSync(path.join(targetRoot, ...userItem.images[0].split("/")));
    expect(savedImage.equals(PNG_1X1_BYTES)).toBe(true);

    expect(activeItems.some((item) => item.kind === "plan" && item.text.includes("Boss Arena Plan"))).toBe(true);
    expect(
      activeItems.some(
        (item) =>
          item.kind === "tool" &&
          item.title === "write" &&
          item.status === "done" &&
          item.detail === "Wrote boss.js (42 lines)",
      ),
    ).toBe(true);
    expect(activeItems.some((item) => item.kind === "agent" && item.text === "Boss arena is ready!")).toBe(true);

    // Verify archived chat log.
    const archivedChatPath = path.join(targetRoot, ".ohmygame", "chats", `${archivedChatId}.jsonl`);
    const archivedLines = readFileSync(archivedChatPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const archivedMeta = archivedLines[0].meta;
    expect(archivedMeta.version).toBe(1);
    expect(archivedMeta.id).toBe(archivedChatId);
    expect(archivedMeta.agent).toBe("pi");
    expect(archivedMeta.model).toBe("openai/gpt-5");
    expect(archivedMeta.effort).toBe("medium");
    expect(archivedMeta.title).toBe("Old prototype idea");
    expect(typeof archivedMeta.archived).toBe("string");
    expect(Number.isFinite(Date.parse(archivedMeta.archived))).toBe(true);
    expect(archivedMeta.handoff).toContain("Person: Old prototype idea");
    expect(archivedMeta.handoff).toContain("Agent: Here is the old prototype.");

    // Idempotency: re-running does not duplicate or overwrite existing chats.
    const sentinel = '{"sentinel":true}\n';
    writeFileSync(activeChatPath, sentinel);
    const second = await migrateProjectChats(project, targetRoot);
    expect(second).toEqual({ migrated: 0, failed: [] });
    expect(readFileSync(activeChatPath, "utf8")).toBe(sentinel);
  });
});

describe("end-to-end moveOver settings, providers, plugins, MCP, skills, UI prefs, cleanup & redaction", () => {
  it.skipIf(process.platform === "win32")(
    "migrates projects, settings, multi-key providers, web search, MCP, skills, v3 plugins, ui.json, global cleanup and redacts secrets",
    async () => {
      const home = makeTempDir();
      const data = path.join(home, "data");
      const pi = path.join(home, "pi-agent");
      const omgHome = path.join(home, "beta6-home");
      const log = path.join(home, "omg.log");

      const tripoSecret = "tripo-secret-xyz";
      const proxyPass = "s3cr3t-proxy-pass";
      const fakeOmg = createFakeOmg(home, log, {
        statusHome: omgHome,
        failTripoMessage: `bad key ${tripoSecret} via proxy ${proxyPass}`,
      });

      // 1. Projects: own folder (with node_modules + canvas docs + game renderer.js + unreal plugin), external, broken, and plugin project.
      const own = path.join(data, "projects", "p1", "workspace");
      const ownStorage = path.join(data, "projects", "p1");
      writeFile(path.join(own, "index.html"), "<p>hi</p>");
      writeFile(path.join(own, "node_modules", "pkg", "index.js"), "ignored");
      writeFile(path.join(own, "canvas", "index.json"), JSON.stringify({ mainDocumentId: "d", documents: [{ id: "d", title: "Design" }] }));
      writeFile(path.join(own, "canvas", "boards", "b.json"), JSON.stringify({ nodes: [{ id: "1", type: "document", data: { documentId: "d" } }] }));
      writeFile(path.join(own, "canvas", "documents", "d.md"), "![hero](../../assets/hero.png)");
      writeFile(path.join(own, "canvas", "renderer.js"), "draw()");
      writeFile(path.join(own, "ohmygame.json"), JSON.stringify({ plugins: ["ohmygame/unreal-engine"] }));
      writeRealisticLegacySessions(own, ownStorage);

      const external = path.join(home, "External Game");
      writeFile(path.join(external, "canvas", "index.json"), "{}");
      writeFile(path.join(external, "ohmygame.json"), JSON.stringify({ type: "godot" }));

      const pluginProjectRoot = path.join(home, "My V2 Plugin Workspace");
      writeFile(path.join(pluginProjectRoot, "index.ts"), "export default {}");
      writeFile(path.join(pluginProjectRoot, "node_modules", "dep", "a.js"), "skip");

      // Collision guard for freeFolder(): existing `.moving` folder pushes copy to `Slime Hop 2`.
      const customGamesFolder = path.join(home, "CustomGames");
      mkdirSync(path.join(customGamesFolder, "Slime Hop.moving"), { recursive: true });

      // 2. Pi auth.json & models.json (including google-generative-ai and >60-char provider title).
      const longProviderTitle = "Gemini Corporate Gateway With An Excessively Long Provider Display Title";
      writeFile(
        path.join(pi, "auth.json"),
        JSON.stringify({
          openai: { type: "api_key", key: "sk-openai-secret" },
          deepseek: { type: "api_key", key: "sk-deepseek-already-set" },
          "github-copilot": { type: "oauth" },
          "custom-gemini": { type: "api_key", key: "sk-custom-gemini-secret" },
        }),
      );
      writeFile(
        path.join(pi, "models.json"),
        `{ // comment allowed
          "providers": {
            "custom-gemini": {
              "name": ${JSON.stringify(longProviderTitle)},
              "baseUrl": "https://gemini-proxy.example.test/v1beta",
              "api": "google-generative-ai",
              "models": [{ "id": "gemini-2.5-pro" }],
            },
          },
        }`,
      );

      // 3. Native provider files & settings JSON files in dataDirectory.
      writeFile(path.join(data, "meshy.json"), JSON.stringify({ apiKey: "meshy-secret-1" }));
      writeFile(path.join(data, "tripo.json"), JSON.stringify({ apiKey: tripoSecret }));
      writeFile(path.join(data, "hyper3d.json"), JSON.stringify({ apiKey: "hyper3d-secret-1" }));
      writeFile(path.join(data, "elevenlabs.json"), JSON.stringify({ apiKey: "elevenlabs-secret-1" }));
      writeFile(
        path.join(data, "seedance.json"),
        JSON.stringify({ volcengineApiKey: "volc-ark-secret", byteplusApiKey: "fallback-byteplus" }),
      );
      writeFile(
        path.join(data, "doubao-voice.json"),
        JSON.stringify({ services: { "volcengine-tts": "fallback-doubao-tts" } }),
      );
      writeFile(
        path.join(data, "minimax.json"),
        JSON.stringify({ globalApiKey: "minimax-global-secret", cnApiKey: "fallback-minimax-cn" }),
      );
      writeFile(path.join(data, "openai-endpoint.json"), JSON.stringify({ baseUrl: "https://oai-gateway.example.test/v1/" }));
      writeFile(
        path.join(data, "openai-images.json"),
        JSON.stringify({
          mode: "separate",
          baseUrl: "https://img-gateway.example.test/v1",
          apiKey: "oai-images-secret",
          models: [
            { id: "gpt-image-1", enabled: true },
            { id: "disabled-model", enabled: false },
          ],
        }),
      );
      writeFile(
        path.join(data, "web-search-settings.json"),
        JSON.stringify({
          enabled: false,
          provider: "custom",
          fallback: false,
          exaApiKey: "exa-secret-key",
          parallelApiKey: "parallel-secret-key",
          custom: {
            name: "CorpSearch",
            endpoint: "https://search.example.test/mcp",
            toolName: "web_search",
            apiKey: "custom-search-secret",
          },
        }),
      );
      writeFile(path.join(data, "agent-instructions.json"), JSON.stringify({ text: "Always write unit tests." }));
      writeFile(path.join(data, "questionnaire-settings.json"), JSON.stringify({ delaySeconds: 180 }));
      writeFile(path.join(data, "file-history-settings.json"), JSON.stringify({ autoClearDays: 30 }));

      // 4. Global Skills in dataDirectory/skill-library/skills.
      writeFile(path.join(data, "skill-library", "skills", "ohmygame-studio", "SKILL.md"), "# legacy studio");
      writeFile(path.join(data, "skill-library", "skills", "existing-skill", "SKILL.md"), "# already there");
      writeFile(path.join(data, "skill-library", "skills", "pixel-art-pro", "SKILL.md"), "# pixel art");

      // 5. Legacy third-party v2 plugin directory on disk.
      const thirdPartyPluginRoot = path.join(data, "plugins", "acme-tool");
      writeFile(path.join(thirdPartyPluginRoot, "plugin.json"), JSON.stringify({ id: "acme/custom-v2" }));
      writeFile(path.join(thirdPartyPluginRoot, "node_modules", "ignored", "x.js"), "skip");

      // 6. Pre-seed <OMG_HOME>/ui.json so existing keys are preserved while missing ones are filled.
      writeFile(
        path.join(omgHome, "ui.json"),
        JSON.stringify({ version: 1, values: { "omg.language": "ja", "custom.keep": "yes" } }),
      );

      // 7. Legacy external-agent global files in fake home (~/.claude.json, ~/.codex/config.toml, legacy skills).
      writeFile(
        path.join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            "ohmygame-studio": { command: "node", args: ["/Applications/OhMyGame.app/ohmygame-mcp.js"] },
            "other-server": { command: "npx", args: ["other-mcp"] },
          },
        }),
      );
      writeFile(
        path.join(home, ".codex", "config.toml"),
        [
          'model = "gpt-5"',
          "",
          "[mcp_servers.ohmygame-studio]",
          'command = "/Applications/OhMyGame.app/ohmygame-mcp"',
          "",
          "[mcp_servers.ohmygame-studio.env]",
          'FOO = "bar"',
          "",
          "[mcp_servers.keep_me]",
          'command = "npx"',
          "",
        ].join("\n"),
      );
      writeFile(
        path.join(home, ".claude", "skills", "ohmygame-studio", "SKILL.md"),
        "---\nname: ohmygame-studio\n---\nLegacy OhMyGame Studio skill",
      );
      writeFile(
        path.join(home, ".agents", "skills", "ohmygame-studio", "SKILL.md"),
        "---\nname: ohmygame-studio\n---\nLegacy OhMyGame Studio skill",
      );

      const options = {
        omg: fakeOmg,
        home,
        env: { OMG_HOME: omgHome },
        dataDirectory: data,
        piAgentDirectory: pi,
        projectsFolder: customGamesFolder,
        proxy: `http://alice:${proxyPass}@127.0.0.1:7890`,
        proxyBypass: "localhost,127.0.0.1",
        externalMcpEnabled: false,
        projects: [
          { id: "p1", name: "Slime: Hop", type: "general", workspacePath: own, storagePath: ownStorage },
          { id: "p2", name: "External Game", type: "general", workspacePath: external },
          { id: "p3", name: "My Plugin Project", type: "plugin", workspacePath: pluginProjectRoot },
          { id: "p4", name: "Broken Canvas", type: "general", workspacePath: external },
        ],
        upgradeCanvas: async (project: MoveOverProject) => {
          if (project.id === "p4") throw new Error("corrupt board");
        },
        pluginSecrets: () => [
          { plugin: "ohmygame/fal", name: "apiKey", value: "fal-secret-key" },
          { plugin: "ohmygame/seedance", name: "byteplusApiKey", value: "byteplus-plugin-secret" },
          { plugin: "ohmygame/doubao-voice", name: "apiKey", value: "speech-plugin-secret" },
          { plugin: "ohmygame/minimax", name: "cnApiKey", value: "minimax-cn-plugin-secret" },
          { plugin: "ohmygame/sketchfab", name: "apiToken", value: "sketchfab-token-secret" },
        ],
        installedPlugins: [
          { id: "ohmygame/godot", official: true },
          { id: "ohmygame/sketchfab", official: true },
          { id: "ohmygame/fal", official: true },
          { id: "ohmygame/web-game-studio", official: true },
          { id: "acme/custom-v2", root: thirdPartyPluginRoot, official: false },
        ],
        mcpServers: [
          { name: "ohmygame", command: "omg", enabled: true },
          { name: "already-here", command: "npx", args: ["dup"], enabled: true },
          { name: "blender-mcp", command: "uvx", args: ["blender-mcp"], env: { API_TOKEN: "mcp-env-secret" }, enabled: true },
          {
            name: "remote-docs",
            url: "https://mcp.example.test/sse",
            headers: { Authorization: "Bearer mcp-header-secret" },
            enabled: false,
          },
        ],
        uiPrefs: {
          language: "en",
          appearance: "dark",
          palette: "warm",
          chatFont: "mono",
          openTo: "last",
          sendKey: "enter",
          runNotifications: true,
          runSound: false,
          keepAwake: false,
          autoUpdate: true,
        },
      };

      const report = await moveOver(options);
      const copied = path.join(customGamesFolder, "Slime Hop 2");

      // Projects & chats.
      expect(report.projects).toEqual([copied, external]);
      expect(report.chats).toBe(2);
      expect(existsSync(path.join(copied, "node_modules"))).toBe(false);
      expect(readFileSync(path.join(copied, "canvas", "renderer.js"), "utf8")).toBe("draw()");
      expect(readFileSync(path.join(copied, "docs", "design.md"), "utf8")).toBe("![hero](../assets/hero.png)");
      expect(existsSync(path.join(copied, ".ohmygame", "canvas", "documents"))).toBe(false);

      // Keys, providers, plugins, skills, MCP servers, proxy.
      expect(report.providers).toEqual([longProviderTitle.slice(0, 60), "OpenAI Images"]);
      expect(report.plugins).toEqual(["sketchfab", "unreal"]);
      expect(report.skills).toEqual(["pixel-art-pro"]);
      expect(report.mcpServers).toEqual(["blender-mcp", "remote-docs"]);
      expect(report.proxy).toBe(true);
      expect(report.keys).toEqual(
        expect.arrayContaining([
          "openai",
          "fal",
          "meshy",
          "hyper3d",
          "elevenlabs",
          "volcengine",
          "minimax",
          "volcengine.byteplusKey",
          "volcengine.speechKey",
          "minimax.chinaKey",
          "sketchfab.apiToken",
          "search:exa",
          "search:parallel",
          "search:custom",
        ]),
      );
      expect(report.keys).not.toContain("deepseek");
      expect(report.keys).not.toContain("tripo");

      // Archive created for plugin project + unmigrated third-party plugin.
      expect(report.archivePath).toBe(path.join(customGamesFolder, "OhMyGame-v5-archive"));
      expect(existsSync(path.join(report.archivePath!, "migration-report.md"))).toBe(true);
      expect(existsSync(path.join(report.archivePath!, "plugin-projects", "My Plugin Project", "index.ts"))).toBe(true);
      expect(existsSync(path.join(report.archivePath!, "plugin-projects", "My Plugin Project", "node_modules"))).toBe(false);
      expect(existsSync(path.join(report.archivePath!, "legacy-plugins", "acme__custom-v2", "plugin.json"))).toBe(true);
      expect(existsSync(path.join(report.archivePath!, "legacy-plugins", "acme__custom-v2", "node_modules"))).toBe(false);

      // Secret redaction in report.failed.
      expect(report.failed.some((line) => line.includes("Broken Canvas"))).toBe(true);
      const tripoFailure = report.failed.find((line) => line.startsWith("tripo:"));
      expect(tripoFailure).toBeDefined();
      expect(tripoFailure).toContain("***");
      expect(tripoFailure).not.toContain(tripoSecret);
      expect(tripoFailure).not.toContain(proxyPass);

      // Parse all recorded `omg` CLI invocations.
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const [cwd = "", args = "", rawInput = ""] = line.split("\t");
          return { cwd, args, input: rawInput ? JSON.parse(rawInput) : undefined };
        });

      // The engine wasn't running, so the one the migration started is stopped at the end.
      expect(calls[0]!.args).toBe("status --no-start --json --yes");
      expect(calls.at(-1)!.args).toBe("stop --no-start --json --yes");

      // Security invariant: no secret ever appears in argv!
      const allSecrets = [
        "sk-openai-secret",
        "sk-deepseek-already-set",
        "sk-custom-gemini-secret",
        "meshy-secret-1",
        tripoSecret,
        "hyper3d-secret-1",
        "elevenlabs-secret-1",
        "volc-ark-secret",
        "byteplus-plugin-secret",
        "speech-plugin-secret",
        "minimax-global-secret",
        "minimax-cn-plugin-secret",
        "sketchfab-token-secret",
        "oai-images-secret",
        "exa-secret-key",
        "parallel-secret-key",
        "custom-search-secret",
        proxyPass,
        "mcp-env-secret",
        "mcp-header-secret",
      ];
      for (const secret of allSecrets) {
        expect(calls.every((call) => !call.args.includes(secret))).toBe(true);
      }

      // `plugin add` for sketchfab happens BEFORE `plugin config` for sketchfab.
      const sketchfabAddIdx = calls.findIndex(
        (c) => c.args.startsWith("plugin add") && c.input?.source === "sketchfab",
      );
      const sketchfabConfigIdx = calls.findIndex(
        (c) => c.args.startsWith("plugin config") && c.input?.plugin === "sketchfab",
      );
      expect(sketchfabAddIdx).toBeGreaterThanOrEqual(0);
      expect(sketchfabConfigIdx).toBeGreaterThan(sketchfabAddIdx);

      // `plugin star` runs in project root for normalized `unreal` & `godot`.
      expect(
        calls.filter((c) => c.args.startsWith("plugin star")).map((c) => ({ cwd: c.cwd, ...c.input })),
      ).toEqual([
        { cwd: copied, name: "unreal", starred: true },
        { cwd: external, name: "godot", starred: true },
      ]);

      // Verify custom providers (google-generative-ai clamped to 60 chars + OpenAI Images).
      const addedProviders = calls.filter((c) => c.args.startsWith("provider add")).map((c) => c.input);
      expect(addedProviders).toEqual([
        {
          name: longProviderTitle.slice(0, 60),
          url: "https://gemini-proxy.example.test/v1beta",
          api: "google-generative-ai",
          models: ["gemini-2.5-pro"],
          key: "sk-custom-gemini-secret",
        },
        {
          name: "OpenAI Images",
          url: "https://img-gateway.example.test/v1",
          api: "openai-images",
          models: ["gpt-image-1"],
          key: "oai-images-secret",
        },
      ]);

      // Verify OpenAI custom base URL.
      expect(calls.filter((c) => c.args.startsWith("provider url --json --input")).map((c) => c.input)).toEqual([
        { provider: "openai", url: "https://oai-gateway.example.test/v1" },
      ]);

      // Verify multi-key plugin configs (pluginSecrets took priority over fallback files).
      const pluginConfigs = calls
        .filter((c) => c.args.startsWith("plugin config --json --input"))
        .map((c) => c.input);
      expect(pluginConfigs).toEqual([
        { plugin: "volcengine", key: "byteplusKey", value: "byteplus-plugin-secret" },
        { plugin: "volcengine", key: "speechKey", value: "speech-plugin-secret" },
        { plugin: "minimax", key: "chinaKey", value: "minimax-cn-plugin-secret" },
        { plugin: "sketchfab", key: "apiToken", value: "sketchfab-token-secret" },
      ]);

      // Verify config set calls.
      const configsSet = new Map<string, string>(
        calls.filter((c) => c.args.startsWith("config set")).map((c) => [c.input.key, c.input.value]),
      );
      expect(configsSet.get("projects.folder")).toBe(customGamesFolder);
      expect(configsSet.get("network.proxy")).toBe(`http://alice:${proxyPass}@127.0.0.1:7890`);
      expect(configsSet.get("network.bypass")).toBe("localhost,127.0.0.1");
      expect(configsSet.get("search.enabled")).toBe("off");
      expect(configsSet.get("search.provider")).toBe("custom");
      expect(configsSet.get("search.fallback")).toBe("off");
      expect(configsSet.get("search.customName")).toBe("CorpSearch");
      expect(configsSet.get("search.customUrl")).toBe("https://search.example.test/mcp");
      expect(configsSet.get("search.customTool")).toBe("web_search");
      expect(configsSet.get("chat.instructions")).toBe("Always write unit tests.");
      expect(configsSet.get("chat.answerAfter")).toBe("180");
      expect(configsSet.get("files.historyDays")).toBe("30");
      expect(configsSet.get("mcp.server")).toBe("off");
      expect(configsSet.get("power.keepAwake")).toBe("off");
      expect(configsSet.get("update.auto")).toBe("on");

      // Verify search-key calls.
      expect(calls.filter((c) => c.args.startsWith("search-key --json --input")).map((c) => c.input)).toEqual([
        { service: "exa", value: "exa-secret-key" },
        { service: "parallel", value: "parallel-secret-key" },
        { service: "custom", value: "custom-search-secret" },
      ]);

      // Verify MCP servers added (ohmygame and duplicate already-here skipped).
      expect(calls.filter((c) => c.args.startsWith("mcp-server add")).map((c) => c.input)).toEqual([
        { name: "blender-mcp", command: ["uvx", "blender-mcp"], env: ["API_TOKEN=mcp-env-secret"], disabled: false },
        {
          name: "remote-docs",
          url: "https://mcp.example.test/sse",
          header: ["Authorization: Bearer mcp-header-secret"],
          disabled: true,
        },
      ]);

      // Verify global skill added (ohmygame-studio and existing-skill skipped).
      expect(calls.filter((c) => c.args.startsWith("skill add")).map((c) => c.input)).toEqual([
        { source: path.join(data, "skill-library", "skills", "pixel-art-pro") },
      ]);

      // Verify ui.json merged without clobbering existing keys.
      expect(JSON.parse(readFileSync(path.join(omgHome, "ui.json"), "utf8"))).toEqual({
        version: 1,
        values: {
          "omg.language": "ja",
          "custom.keep": "yes",
          "omg.appearance": "dark",
          "omg.palette": "warm",
          "omg.chatFont": "mono",
          "omg.openTo": "last",
          "omg.sendKey": "enter",
          "omg.runNotifications": "on",
          "omg.runSound": "off",
          "omg.onboarding": "done",
          "omg.choicesMoved": "1",
        },
      });

      // Verify global legacy ohmygame-studio cleanup & `omg setup` invocation.
      const claudeJson = JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8"));
      expect(claudeJson.mcpServers).not.toHaveProperty("ohmygame-studio");
      expect(claudeJson.mcpServers).toHaveProperty("other-server");

      const codexToml = readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      expect(codexToml).not.toContain("ohmygame-studio");
      expect(codexToml).toContain("[mcp_servers.keep_me]");
      expect(codexToml).toContain('model = "gpt-5"');

      expect(existsSync(path.join(home, ".claude", "skills", "ohmygame-studio"))).toBe(false);
      expect(existsSync(path.join(home, ".agents", "skills", "ohmygame-studio"))).toBe(false);
      expect(calls.some((c) => c.args === "setup claude")).toBe(true);
      expect(calls.some((c) => c.args === "setup codex")).toBe(true);

      // Add a new v5 chat to already-moved project p1 and re-run moveOver: new chat migrates while project isn't duplicated.
      writeFile(
        path.join(data, "projects", "p1", "session", "2026-04-05_late-chat.jsonl"),
        [
          JSON.stringify({ type: "session", version: 3, id: "late-chat-1", timestamp: "2026-04-05T10:00:00.000Z", cwd: own }),
          JSON.stringify({ type: "model_change", id: "mc1", parentId: null, timestamp: "2026-04-05T10:00:01.000Z", provider: "moonshotai", modelId: "kimi-k2" }),
          JSON.stringify({ type: "message", id: "m1", parentId: "mc1", timestamp: "2026-04-05T10:00:02.000Z", message: { role: "user", content: [{ type: "text", text: "Keep moonshotai provider" }], timestamp: Date.parse("2026-04-05T10:00:02.000Z") } }),
          JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-04-05T10:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: "Done." }], provider: "moonshotai", model: "kimi-k2", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.parse("2026-04-05T10:00:03.000Z") } }),
        ].join("\n") + "\n",
      );
      const second = await moveOver(options);
      expect(second.projects).toEqual([]);
      expect(second.chats).toBe(1);
      const lateChatId = createHash("sha256").update("late-chat-1").digest("hex").slice(0, 16);
      const lateMeta = JSON.parse(readFileSync(path.join(copied, ".ohmygame", "chats", `${lateChatId}.jsonl`), "utf8").split("\n")[0]!).meta;
      expect(lateMeta.agent).toBe("pi");
      expect(lateMeta.model).toBe("moonshotai/kimi-k2");
      const done = JSON.parse(readFileSync(path.join(data, "moved-over.json"), "utf8")).projects;
      expect(done).toHaveProperty("p1", copied);
      expect(done).toHaveProperty("p2", external);
      expect(done).not.toHaveProperty("p4");
    },
  );

  it("classifies legacy plugins and redacts longest secrets first", () => {
    const classified = classifyLegacyPlugins([
      { id: "ohmygame/unreal-engine", official: true },
      { id: "ohmygame/fal", official: true },
      { id: "ohmygame/game-studio", official: true },
      { id: "thirdparty/cool-tool", root: "/tmp/cool-tool", official: false },
    ]);
    expect(classified.v3Plugins).toEqual(["unreal"]);
    expect(classified.unmigratedPlugins).toEqual([
      {
        id: "thirdparty/cool-tool",
        root: "/tmp/cool-tool",
        reason: "Legacy v2 plugin has no automatic Beta 6 equivalent",
      },
    ]);

    // Longest secret is replaced before shorter prefix, and short (<6 char) values never mangle messages.
    expect(
      redactReportSecrets(
        ["failed with sk-12345678, sk-123 and code 1 true"],
        ["1", "true", "sk-123", "sk-12345678"],
      ),
    ).toEqual(["failed with ***, *** and code 1 true"]);
  });

  it.skipIf(process.platform === "win32")(
    "defers omg setup into pendingSetup for staged macOS binaries and ignores third-party plugin secret collisions",
    async () => {
      const home = makeTempDir();
      const data = path.join(home, "data");
      const pi = path.join(home, "pi-agent");
      mkdirSync(data, { recursive: true });
      mkdirSync(pi, { recursive: true });
      const stagedDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ohmygame-upgrade-test-")));
      tempDirs.push(stagedDir);
      const log = path.join(home, "staged-omg.log");
      const stagedOmg = path.join(stagedDir, "OhMyGame.app", "Contents", "MacOS", "omg");
      mkdirSync(path.dirname(stagedOmg), { recursive: true });
      writeFileSync(
        stagedOmg,
        `#!/bin/sh
input=$(cat)
printf '%s|%s\\n' "$*" "$input" >> "${log}"
case "$*" in
  "provider list"*) echo '{"ok":true,"result":{"data":{"providers":[{"id":"openai","set":false,"title":"OpenAI"}]}}}' ;;
  *) echo '{"ok":true,"result":{"data":{}}}' ;;
esac
`,
      );
      chmodSync(stagedOmg, 0o755);

      const codexHome = path.join(home, "custom-codex");
      writeFile(
        path.join(codexHome, "config.toml"),
        '[mcp_servers.ohmygame-studio]\ncommand = "/old/ohmygame-mcp"\n',
      );
      writeFile(
        path.join(home, ".claude.json"),
        JSON.stringify({ mcpServers: { "ohmygame-studio": { command: "/old/ohmygame-mcp" } } }),
      );

      const report = await moveOver({
        omg: stagedOmg,
        home,
        env: { ...process.env, CODEX_HOME: codexHome },
        dataDirectory: data,
        piAgentDirectory: pi,
        projects: [],
        upgradeCanvas: async () => {},
        pluginSecrets: () => [{ plugin: "acme/openai", name: "apiKey", value: "sk-thirdparty-secret" }],
      });

      expect(report.pendingSetup).toEqual(["claude", "codex"]);
      expect(report.keys).toEqual([]);
      const logged = readFileSync(log, "utf8");
      expect(logged).not.toContain("setup");
      expect(logged).not.toContain("sk-thirdparty-secret");
      expect(readFileSync(path.join(codexHome, "config.toml"), "utf8")).not.toContain("ohmygame-studio");
    },
  );
});

describe("legacy archive & manual ZIP backup export", () => {
  it("archiveLegacyItems creates nothing when empty, and archives plugin projects + unmigrated plugins with report otherwise", async () => {
    const into = makeTempDir();
    expect(await archiveLegacyItems({ into, pluginProjects: [], unmigratedPlugins: [] })).toBeUndefined();
    expect(existsSync(path.join(into, "OhMyGame-v5-archive"))).toBe(false);

    const src = makeTempDir();
    const pluginProj = path.join(src, "my-plugin-proj");
    writeFile(path.join(pluginProj, "src", "main.ts"), "export const x = 1;");
    writeFile(path.join(pluginProj, "node_modules", "foo", "index.js"), "skip");
    writeFile(path.join(pluginProj, ".git", "HEAD"), "ref: refs/heads/main");

    const legacyPlugin = path.join(src, "legacy-plugin");
    writeFile(path.join(legacyPlugin, "plugin.json"), '{"id":"acme/v2"}');
    writeFile(path.join(legacyPlugin, "node_modules", "bar", "index.js"), "skip");

    const archivePath = await archiveLegacyItems({
      into,
      pluginProjects: [{ id: "pp1", name: "My Plugin", type: "plugin", workspacePath: pluginProj }],
      unmigratedPlugins: [{ id: "acme/v2", root: legacyPlugin, reason: "Custom v2 plugin" }],
    });

    expect(archivePath).toBe(path.join(into, "OhMyGame-v5-archive"));
    const reportMd = readFileSync(path.join(archivePath!, "migration-report.md"), "utf8");
    expect(reportMd).toContain("My Plugin");
    expect(reportMd).toContain("acme/v2");
    expect(existsSync(path.join(archivePath!, "plugin-projects", "My Plugin", "src", "main.ts"))).toBe(true);
    expect(existsSync(path.join(archivePath!, "plugin-projects", "My Plugin", "node_modules"))).toBe(false);
    expect(existsSync(path.join(archivePath!, "plugin-projects", "My Plugin", ".git"))).toBe(false);
    expect(existsSync(path.join(archivePath!, "legacy-plugins", "acme__v2", "plugin.json"))).toBe(true);
    expect(existsSync(path.join(archivePath!, "legacy-plugins", "acme__v2", "node_modules"))).toBe(false);
  });

  it("exportLegacyBackupZip produces a valid zip with report, markdown chats, plugin projects and legacy plugins, excluding node_modules", async () => {
    const dir = makeTempDir();
    const gameWorkspace = path.join(dir, "game-workspace");
    const gameStorage = path.join(dir, "game-storage");
    mkdirSync(gameWorkspace, { recursive: true });
    writeRealisticLegacySessions(gameWorkspace, gameStorage);

    const pluginProj = path.join(dir, "plugin-workspace");
    writeFile(path.join(pluginProj, "index.js"), "module.exports = {};");
    writeFile(path.join(pluginProj, "node_modules", "pkg", "index.js"), "skip me");

    const legacyPlugin = path.join(dir, "legacy-v2-plugin");
    writeFile(path.join(legacyPlugin, "plugin.json"), '{"id":"acme/tool"}');
    writeFile(path.join(legacyPlugin, "node_modules", "dep", "index.js"), "skip me too");

    const outputPath = path.join(dir, "out", "ohmygame-v5-backup.zip");
    const result = await exportLegacyBackupZip({
      outputPath,
      projects: [
        { id: "g1", name: "Boss Arena", type: "general", workspacePath: gameWorkspace, storagePath: gameStorage },
        { id: "p1", name: "Custom Plugin", type: "plugin", workspacePath: pluginProj },
      ],
      unmigratedPlugins: [{ id: "acme/tool", root: legacyPlugin, reason: "Legacy third-party plugin" }],
    });

    expect(result).toEqual({
      path: outputPath,
      chats: 2,
      pluginProjects: 1,
      legacyPlugins: 1,
    });

    const entries = await readZipEntries(outputPath);
    const names = [...entries.keys()];

    expect(names).toContain("migration-report.md");
    expect(entries.get("migration-report.md")!.toString("utf8")).toContain("Exported chats: 2");
    expect(names).toContain("chats/Boss Arena/Boss Fight Design.md");
    expect(names).toContain("chats/Boss Arena/Old prototype idea.md");
    expect(entries.get("chats/Boss Arena/Boss Fight Design.md")!.toString("utf8")).toContain(
      "Build the boss arena using this mockup",
    );
    expect(names).toContain("plugin-projects/Custom Plugin/index.js");
    expect(names).toContain("legacy-plugins/acme__tool/plugin.json");
    expect(names.some((name) => name.includes("node_modules"))).toBe(false);
  });

  it("checks free disk space before downloading and cleans stale upgrade staging directories", async () => {
    const home = makeTempDir();
    const stagingBase = makeTempDir();
    const stale = path.join(stagingBase, "ohmygame-upgrade-old-crash");
    writeFile(path.join(stale, "partial.tar.gz"), "leftover");
    const unrelated = path.join(stagingBase, "other-folder");
    writeFile(path.join(unrelated, "keep.txt"), "keep");

    const fetcher = vi.fn();
    const mover = new MoveOver(home, "darwin", {}, {
      stagingBase,
      fetcher: fetcher as unknown as typeof fetch,
      freeSpaceBytes: async () => 50 * 1024 * 1024,
    });

    await mover.install();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(mover.state()).toMatchObject({
      status: "failed",
      message: expect.stringContaining("Not enough free disk space"),
    });
  });

  it("registers large in-app projects in place when disk space is low, cleans stale .moving leftovers, resumes inProgress, and writes a secret-free migration guide", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const piDir = path.join(root, "pi-agent");
    const gamesDir = path.join(home, "Games");
    const logPath = path.join(root, "omg.log");
    const fakeOmg = createFakeOmg(root, logPath);

    // Stale crash residue with marker should be removed; user folder without marker stays.
    const staleMoving = path.join(gamesDir, "HalfCopied.moving");
    writeFile(path.join(staleMoving, ".ohmygame-moving"), "p-stale\n");
    writeFile(path.join(staleMoving, "partial.bin"), "junk");
    const userMoving = path.join(gamesDir, "UserOwned.moving");
    writeFile(path.join(userMoving, "mine.txt"), "keep");

    // Project 1: in-app project when free space is too low to duplicate -> registered in place.
    const hugeWorkspace = path.join(dataDir, "projects", "p-huge", "workspace");
    writeFile(path.join(hugeWorkspace, "index.html"), "<h1>Huge</h1>");
    writeFile(path.join(hugeWorkspace, "canvas", "index.json"), JSON.stringify({ version: 1, boards: [] }));

    // Project 2: simulates power loss right after rename before moved-over.json recorded `done`.
    const resumedWorkspace = path.join(dataDir, "projects", "p-resumed", "workspace");
    writeFile(path.join(resumedWorkspace, "index.html"), "<h1>Resumed</h1>");
    const alreadyRenamed = path.join(gamesDir, "Resumed Game");
    writeFile(path.join(alreadyRenamed, "index.html"), "<h1>Resumed</h1>");
    writeFile(
      path.join(dataDir, "moved-over.json"),
      JSON.stringify({ version: 1, projects: {}, inProgress: { "p-resumed": alreadyRenamed } }),
    );

    const report = await moveOver({
      omg: fakeOmg,
      dataDirectory: dataDir,
      piAgentDirectory: piDir,
      home,
      allowClone: false,
      freeSpaceBytes: async () => 10 * 1024 * 1024, // below 512MB headroom
      projects: [
        { id: "p-huge", name: "Huge World", type: "web-game", workspacePath: hugeWorkspace },
        { id: "p-resumed", name: "Resumed Game", type: "web-game", workspacePath: resumedWorkspace },
      ],
      upgradeCanvas: async () => {},
      pluginSecrets: () => [{ plugin: "tripo", name: "apiKey", value: "sk-super-secret-value" }],
    });

    expect(existsSync(staleMoving)).toBe(false);
    expect(existsSync(userMoving)).toBe(true);
    // Low disk space: huge project registered at its original folder without copying into Games/Huge World.
    expect(existsSync(path.join(gamesDir, "Huge World"))).toBe(false);
    expect(report.projects).toContain(hugeWorkspace);
    expect(report.keptInPlace).toEqual(["Huge World"]);
    // Original legacy canvas/ stays untouched for an in-place project.
    expect(existsSync(path.join(hugeWorkspace, "canvas", "index.json"))).toBe(true);
    expect(existsSync(path.join(hugeWorkspace, ".ohmygame", "canvas", "index.json"))).toBe(true);
    // Resumed project reused `Games/Resumed Game` without creating `Resumed Game 2`.
    expect(report.projects).toContain(alreadyRenamed);
    expect(existsSync(path.join(gamesDir, "Resumed Game 2"))).toBe(false);

    // Lightweight Markdown migration guide was written and lists locations with zero secrets.
    expect(report.guidePath).toBe(path.join(gamesDir, "OhMyGame-v5-migration-guide.md"));
    const guideText = readFileSync(report.guidePath!, "utf8");
    expect(guideText).toContain("旧版 OhMyGame 的数据没有被删除");
    expect(guideText).toContain("has not been deleted");
    expect(guideText).toContain(dataDir);
    expect(guideText).toContain(hugeWorkspace);
    expect(guideText).toContain("no extra space used");
    expect(guideText).toContain(alreadyRenamed);
    expect(guideText).not.toContain("sk-super-secret-value");

    // Standalone guide writer works offline too.
    const manualGuide = path.join(root, "manual-guide.md");
    const manual = await writeMigrationGuideMarkdown({
      outputPath: manualGuide,
      dataDirectory: dataDir,
      piAgentDirectory: piDir,
      targetProjectsFolder: gamesDir,
      projects: [{ id: "p-huge", name: "Huge World", type: "web-game", workspacePath: hugeWorkspace }],
    });
    expect(manual).toEqual({ path: manualGuide, dataDirectory: dataDir, projects: 1 });
    expect(readFileSync(manualGuide, "utf8")).toContain("Import project → Open folder");
  });
});

it("writes a conversation as Markdown: what was said, plans and the tools that ran", () => {
  const turns = [
    {
      id: "t",
      conversationId: "c",
      status: "completed",
      items: [
        { id: "1", turnId: "t", type: "userMessage", text: "make a slime game" },
        { id: "2", turnId: "t", type: "dynamicToolCall", toolCallId: "x", tool: "write", status: "completed" },
        { id: "3", turnId: "t", type: "reasoning", text: "hmm", status: "completed" },
        { id: "4", turnId: "t", type: "agentMessage", text: "Made it.", status: "completed" },
      ],
    },
  ] as unknown as Turn[];
  expect(conversationMarkdown("Slime", turns, { you: "You", agent: "Agent" })).toBe(
    "# Slime\n\n## You\n\nmake a slime game\n\n> write\n\n## Agent\n\nMade it.\n",
  );
});
