// install.sh against a small stand-in package in a fake HOME: installing, reinstalling over a running copy,
// a damaged download, someone else's `omg`, and uninstalling.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createTarGz, linuxTarOwnerFlags, TAR } from "../packages/engine/src/core/process.ts";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { assertNoSourceMaps, assertStaticElf, ensureRustTarget, linuxMuslTarget, noSourceMaps } from "../scripts/package.ts";
import { normalizeReleaseTag, staleR2Releases, tagsFromMacUpdateManifest } from "../scripts/release.ts";
import { macBundleVersion, type Ran, signMac } from "../scripts/sign.ts";

const script = path.resolve(import.meta.dirname, "../install.sh");
const arch = process.arch === "x64" ? "x64" : "arm64";
const platform = process.platform === "win32" ? "win32" : "linux";
const name = `omg-${platform}-${arch}`;
let temp: string;
let home: string;
let downloads: string;
let log: string;

/** A Linux/Windows stand-in package whose `omg` only writes down how it was called. */
function makePackage(version: string) {
  const folder = path.join(temp, "build", name);
  rmSync(folder, { recursive: true, force: true, maxRetries: 20 });
  mkdirSync(path.join(folder, "bin"), { recursive: true });
  writeFileSync(path.join(folder, "bin/omg"), `#!/bin/sh\necho "${version} $*" >> "${log}"\n[ "$1" = --version ] && echo "omg ${version} (protocol 1)"\nexit 0\n`);
  chmodSync(path.join(folder, "bin/omg"), 0o755);
  const archive = path.join(downloads, `${name}.tar.gz`);
  spawnSync("tar", ["-czf", archive, "-C", path.join(temp, "build"), name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  writeFileSync(`${archive}.sha256`, `${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${name}.tar.gz\n`);
  writeFileSync(path.join(downloads, `${name}.version`), `${version}\n`);
}

/** A self-contained macOS `OhMyGame.app` tarball as `bun run package` builds it. */
function makeMacPackage(version: string, options: { damage?: boolean; arch?: string } = {}) {
  const targetArch = options.arch ?? arch;
  const staging = path.join(temp, "mac-build");
  rmSync(staging, { recursive: true, force: true, maxRetries: 20 });
  const app = path.join(staging, "OhMyGame.app");
  mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
  mkdirSync(path.join(app, "Contents/Resources/omg"), { recursive: true });
  writeFileSync(path.join(app, "Contents/Info.plist"), "<dict><key>CFBundleIdentifier</key><string>ai.ohmygame.desktop</string></dict>\n");
  writeFileSync(path.join(app, "Contents/MacOS/omg"), `#!/bin/sh\necho "${version} $*" >> "${log}"\n[ "$1" = --version ] && echo "omg ${version} (protocol 1)"\nexit 0\n`);
  chmodSync(path.join(app, "Contents/MacOS/omg"), 0o755);
  const archiveName = `OhMyGame-${version}-${targetArch}.app.tar.gz`;
  const archive = path.join(downloads, archiveName);
  spawnSync("tar", ["-czf", archive, "-C", staging, "OhMyGame.app"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const hash = options.damage ? "0".repeat(64) : createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(`${archive}.sha256`, `${hash}  ${archiveName}\n`);
  writeFileSync(path.join(downloads, `omg-darwin-${targetArch}.version`), `${version}\n`);
  return { archiveName, hash };
}

/** sh, and dash where there is one (Debian and Ubuntu's sh): the script must stay plain POSIX. */
const shells = ["sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])];
let shell = "sh";

function installOn(system: string, ...args: string[]) {
  writeFileSync(path.join(temp, "uname"), `#!/bin/sh\ncase "$1" in -s) echo ${system} ;; *) /usr/bin/uname "$@" ;; esac\n`, { mode: 0o755 });
  const result = spawnSync(shell, [script, ...args], {
    encoding: "utf8",
    env: { HOME: home, PATH: `${temp}:/usr/bin:/bin`, SHELL: "/bin/zsh", TMPDIR: temp, OMG_DOWNLOAD_URL: downloads },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function install(...args: string[]) {
  return installOn("Linux", ...args);
}

const data = () => path.join(home, ".local/share/omg");
const link = (file = "omg") => path.join(home, ".local/bin", file);
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

beforeEach(() => {
  temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-install-")));
  home = path.join(temp, "home");
  downloads = path.join(temp, "downloads");
  log = path.join(temp, "calls.log");
  mkdirSync(home);
  mkdirSync(downloads);
});

afterEach(() => rmSync(temp, { recursive: true, force: true, maxRetries: 20 }));

// Windows has install.ps1.
describe.skipIf(process.platform === "win32").each(shells)("install.sh in %s", (which) => {
  beforeEach(() => {
    shell = which;
  });

  test("installs for this user, links omg and ohmygame, and says how to reach them", () => {
    makePackage("1.0.0");
    const result = install();
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain(`Installed omg 1.0.0 (protocol 1) in ${data()}.`);
    expect(result.stdout).toContain(`${path.join(home, ".local/bin")} is not on your PATH. Add it, then open a new terminal:\n  echo 'export PATH="${path.join(home, ".local/bin")}:$PATH"' >> ~/.zshrc`);
    for (const file of ["omg", "ohmygame"]) expect(readlinkSync(link(file))).toBe(path.join(data(), "bin/omg"));
    expect(spawnSync(link("ohmygame"), ["--version"], { encoding: "utf8" }).stdout.trim()).toBe("omg 1.0.0 (protocol 1)");
    // Nothing left behind in the temp folder but what the test made.
    expect(spawnSync("ls", [temp], { encoding: "utf8" }).stdout.trim().split("\n").sort()).toEqual(["build", "calls.log", "downloads", "home", "uname"]);
  });

  test("installing again stops the running engine first and replaces the old copy", () => {
    makePackage("1.0.0");
    install();
    makePackage("1.1.0");
    expect(install()).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed omg 1.1.0") });
    expect(calls()).toContain("1.0.0 stop --no-start --maintenance");
    expect(existsSync(`${data()}.old`)).toBe(false);
  });

  test("a damaged download changes nothing", () => {
    makePackage("1.0.0");
    install();
    makePackage("2.0.0");
    writeFileSync(path.join(downloads, `${name}.tar.gz.sha256`), `${"0".repeat(64)}  ${name}.tar.gz\n`);
    expect(install()).toMatchObject({ code: 1, stderr: "omg install: The download is damaged (its SHA-256 doesn't match). Nothing was changed.\n" });
    expect(spawnSync(link(), ["--version"], { encoding: "utf8" }).stdout).toContain("1.0.0");
    expect(calls().some((line) => line.startsWith("1.0.0 stop "))).toBe(false);
  });

  test("leaves another program's omg alone", () => {
    mkdirSync(path.dirname(link()), { recursive: true });
    writeFileSync(link(), "someone else's\n");
    makePackage("1.0.0");
    const result = install();
    expect(result.stdout).toContain(`Left ${link()} alone: it is another program.`);
    expect(readFileSync(link(), "utf8")).toBe("someone else's\n");
    expect(readlinkSync(link("ohmygame"))).toBe(path.join(data(), "bin/omg"));
    expect(install("--uninstall")).toMatchObject({ code: 0 });
    expect(readFileSync(link(), "utf8")).toBe("someone else's\n");
  });

  test("uninstalling removes the program and keeps your games and data", () => {
    makePackage("1.0.0");
    install();
    mkdirSync(path.join(home, ".ohmygame"));
    writeFileSync(path.join(home, ".ohmygame/config.json"), "{}");
    const result = install("--uninstall");
    expect(result).toMatchObject({ code: 0, stdout: "Removed omg. Your games, and its settings and sign-in in ~/.ohmygame, are still there.\n" });
    expect(calls()).toContain("1.0.0 stop --no-start --maintenance");
    expect(existsSync(data())).toBe(false);
    expect(existsSync(link()) || existsSync(link("ohmygame"))).toBe(false);
    expect(existsSync(path.join(home, ".ohmygame/config.json"))).toBe(true);
    expect(install("--uninstall")).toMatchObject({ code: 0, stdout: `omg is not installed in ${data()}.\n` });
  });

  test("macOS installs self-contained OhMyGame.app into ~/Applications, migrates legacy installs, and supports --uninstall", () => {
    const apps = path.join(home, "Applications");
    const appPath = path.join(apps, "OhMyGame.app");

    // Simulate a legacy ~/.local/share/omg install with ~/Applications/OhMyGame.app symlink.
    mkdirSync(path.join(data(), "bin"), { recursive: true });
    mkdirSync(path.join(data(), "OhMyGame.app/Contents/MacOS"), { recursive: true });
    writeFileSync(path.join(data(), "bin/omg"), `#!/bin/sh\necho "legacy $*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
    mkdirSync(apps, { recursive: true });
    symlinkSync(path.join(data(), "OhMyGame.app"), appPath);
    mkdirSync(path.dirname(link()), { recursive: true });
    symlinkSync(path.join(data(), "bin/omg"), link("omg"));
    symlinkSync(path.join(data(), "bin/omg"), link("ohmygame"));

    makeMacPackage("1.0.0");
    expect(installOn("Darwin")).toMatchObject({ code: 0, stdout: expect.stringContaining(`The desktop app is in ${apps}.`) });
    expect(calls()).toContain("legacy stop --no-start --maintenance");
    expect(existsSync(data())).toBe(false);
    expect(existsSync(path.join(appPath, "Contents/MacOS/omg"))).toBe(true);
    for (const file of ["omg", "ohmygame"]) expect(readlinkSync(link(file))).toBe(path.join(appPath, "Contents/MacOS/omg"));

    // A damaged update changes nothing.
    makeMacPackage("2.0.0", { damage: true });
    expect(installOn("Darwin")).toMatchObject({ code: 1, stderr: expect.stringContaining("SHA-256 doesn't match") });
    expect(spawnSync(link("omg"), ["--version"], { encoding: "utf8" }).stdout).toContain("1.0.0");

    // Reinstalling replaces the app cleanly and --uninstall removes it while keeping ~/.ohmygame.
    makeMacPackage("1.1.0");
    expect(installOn("Darwin")).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed omg 1.1.0") });
    expect(calls()).toContain("1.0.0 stop --no-start --maintenance");
    mkdirSync(path.join(home, ".ohmygame"), { recursive: true });
    writeFileSync(path.join(home, ".ohmygame/config.json"), "{}");
    expect(installOn("Darwin", "--uninstall")).toMatchObject({ code: 0, stdout: expect.stringContaining("Removed omg.") });
    expect(existsSync(appPath)).toBe(false);
    expect(existsSync(link("omg")) || existsSync(link("ohmygame"))).toBe(false);
    expect(existsSync(path.join(home, ".ohmygame/config.json"))).toBe(true);

    // Someone else's OhMyGame.app (without our bundle identifier) is never overwritten or deleted.
    mkdirSync(appPath, { recursive: true });
    expect(installOn("Darwin")).toMatchObject({ code: 1, stderr: expect.stringContaining("Left") });
    expect(installOn("Darwin", "--uninstall")).toMatchObject({ code: 0 });
    expect(existsSync(appPath)).toBe(true);
  });

  test("a missing package fails before touching anything", () => {
    expect(install()).toMatchObject({ code: 1, stderr: `omg install: No ${name}.tar.gz in ${downloads}.\n` });
    expect(existsSync(path.join(home, ".local"))).toBe(false);
  });

  test("fails over cleanly from mirror to GitHub with curl timeouts and consistent source pairing", () => {
    // Mirror serves a newer version file (2.0.0) but fails on the archive; GitHub serves complete 1.1.0 with uppercase SHA-256.
    const mirrorDir = path.join(temp, "mirror");
    const githubDir = path.join(temp, "github");
    mkdirSync(mirrorDir);
    mkdirSync(githubDir);
    makeMacPackage("1.1.0");
    for (const file of [`omg-darwin-${arch}.version`, `OhMyGame-1.1.0-${arch}.app.tar.gz`, `OhMyGame-1.1.0-${arch}.app.tar.gz.sha256`]) {
      copyFileSync(path.join(downloads, file), path.join(githubDir, file));
    }
    const ghSha = path.join(githubDir, `OhMyGame-1.1.0-${arch}.app.tar.gz.sha256`);
    writeFileSync(ghSha, readFileSync(ghSha, "utf8").toUpperCase());
    writeFileSync(path.join(mirrorDir, `omg-darwin-${arch}.version`), "2.0.0\n");

    const curlArgsLog = path.join(temp, "curl-args.log");
    writeFileSync(
      path.join(temp, "curl"),
      `#!/bin/sh
echo "$*" >> "${curlArgsLog}"
url=""
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    http://*|https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
file=$(basename "$url")
case "$url" in
  https://updates.ohmygame.ai/*) [ -f "${mirrorDir}/$file" ] && cp "${mirrorDir}/$file" "$out" || exit 22 ;;
  https://github.com/*) [ -f "${githubDir}/$file" ] && cp "${githubDir}/$file" "$out" || exit 22 ;;
  *) exit 22 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(path.join(temp, "uname"), `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; *) /usr/bin/uname "$@" ;; esac\n`, { mode: 0o755 });
    const result = spawnSync(shell, [script], {
      encoding: "utf8",
      env: { HOME: home, PATH: `${temp}:/usr/bin:/bin`, SHELL: "/bin/zsh", TMPDIR: temp },
    });
    expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining("trying GitHub") });
    expect(result.stdout).toContain("Installed omg 1.1.0");
    const curlCalls = readFileSync(curlArgsLog, "utf8");
    expect(curlCalls).toContain("--connect-timeout 15");
    expect(curlCalls).toContain("--speed-time 30");
  });
});

describe.runIf(process.platform === "win32")("install.ps1", () => {
  const omg = path.resolve(import.meta.dirname, "../crates/omg/target/debug/omg.exe");
  const place = () => path.join(temp, "omg");
  beforeAll(() => execFileSync("cargo", ["build", "-q", "--manifest-path", path.resolve(import.meta.dirname, "../crates/omg/Cargo.toml")], { stdio: "inherit" }), 300_000);

  /** The package as `bun run package` makes it on Windows, with the real omg.exe. */
  function pack(damage = false) {
    const folder = path.join(temp, "build", name);
    rmSync(folder, { recursive: true, force: true, maxRetries: 20 });
    mkdirSync(path.join(folder, "bin"), { recursive: true });
    copyFileSync(omg, path.join(folder, "bin", "omg.exe"));
    // A program that keeps running stands in for the desktop app left in the tray.
    copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"), path.join(folder, "bin", "omg-desktop.exe"));
    const archive = path.join(downloads, `${name}.tar.gz`);
    execFileSync(TAR, ["-czf", archive, "-C", path.join(temp, "build"), name]);
    writeFileSync(`${archive}.sha256`, `${damage ? "0".repeat(64) : createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${name}.tar.gz\n`);
  }

  // From a folder, into the temp folder, with the user's PATH left alone.
  const install = (...args: string[]) =>
    spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.resolve(import.meta.dirname, "../install.ps1"), ...args], {
      cwd: temp,
      encoding: "utf8",
      env: { ...process.env, OMG_DOWNLOAD_URL: downloads, OMG_INSTALL_DIR: "./omg/", OMG_KEEP_PATH: "1", OMG_HOME: path.join(home, ".ohmygame"), OMG_START_MENU: path.join(temp, "Programs") },
    });

  /** The installed desktop app, running until it is stopped. */
  const startDesktop = (folder = place()) => running.push(spawn(path.join(folder, "bin", "omg-desktop.exe"), ["-n", "120", "127.0.0.1"], { stdio: "ignore" }));
  const running: ChildProcess[] = [];
  afterAll(() => running.forEach((each) => each.kill()));

  test("installs omg and ohmygame and the desktop app's Start menu shortcut, keeps the install when the download is damaged, and uninstalls", () => {
    pack();
    expect(install()).toMatchObject({ stderr: "", status: 0, stdout: expect.stringMatching(/The desktop app is in the Start menu as OhMyGame\.\s+Installed omg \S+ \(protocol 1\) in /) });
    expect(existsSync(path.join(temp, "Programs", "OhMyGame.lnk"))).toBe(true);
    expect(spawnSync(`"${path.join(place(), "bin", "ohmygame.cmd")}" --version`, { shell: true, encoding: "utf8" }).stdout).toMatch(/^omg \S+ \(protocol 1\)/);
    pack(true);
    expect(install()).toMatchObject({ status: 1, stderr: expect.stringContaining("The download is damaged") });
    expect(existsSync(path.join(place(), "bin", "omg.exe"))).toBe(true);
    // Reinstalling and uninstalling stop the desktop app running from the install, as from the tray.
    pack();
    startDesktop();
    expect(install()).toMatchObject({ stderr: "", status: 0 });
    startDesktop();
    expect(install()).toMatchObject({ stderr: "", status: 0 });
    const old = `${place()}.old`;
    expect(existsSync(old)).toBe(false);
    // A failed swap can leave only the backup, with the desktop app still running from it.
    renameSync(place(), old);
    startDesktop(old);
    expect(install("-Uninstall")).toMatchObject({ stderr: "", status: 0, stdout: expect.stringContaining("Removed omg.") });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(path.join(temp, "Programs", "OhMyGame.lnk"))).toBe(false);
  }, 120_000);

  test("falls back to x64 package on Windows ARM64 when no arm64 package is present", () => {
    pack();
    const result = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.resolve(import.meta.dirname, "../install.ps1")], {
      cwd: temp,
      encoding: "utf8",
      env: { ...process.env, PROCESSOR_ARCHITECTURE: "ARM64", OMG_DOWNLOAD_URL: downloads, OMG_INSTALL_DIR: "./omg/", OMG_KEEP_PATH: "1", OMG_HOME: path.join(home, ".ohmygame"), OMG_START_MENU: path.join(temp, "Programs") },
    });
    expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining("omg-win32-x64") });
  }, 120_000);
});

describe("scripts/release.ts collect (win32-x64 setup)", () => {
  test("checks the Windows setup installer when win32-x64 is collected, while keeping install.ps1", () => {
    const release = (...args: string[]) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../scripts/release.ts"), "collect", downloads, ...args], { encoding: "utf8" });
    const tag = `v${ENGINE_VERSION}`;
    const archive = path.join(downloads, "omg-win32-x64.tar.gz");
    writeFileSync(archive, "archive");
    writeFileSync(`${archive}.sha256`, `${createHash("sha256").update("archive").digest("hex")}  omg-win32-x64.tar.gz\n`);
    writeFileSync(path.join(downloads, "omg-win32-x64.version"), `${ENGINE_VERSION}\n`);
    expect(release("--tag", tag, "--platforms", "win32-x64")).toMatchObject({ status: 1, stderr: expect.stringContaining(`OhMyGame-${ENGINE_VERSION}-win-x64-setup.exe`) });

    const setup = `OhMyGame-${ENGINE_VERSION}-win-x64-setup.exe`;
    writeFileSync(path.join(downloads, setup), "setup-exe");
    writeFileSync(path.join(downloads, `${setup}.sha256`), `${createHash("sha256").update("setup-exe").digest("hex")}  ${setup}\n`);
    expect(release("--tag", tag, "--platforms", "win32-x64")).toMatchObject({ status: 0, stdout: `${downloads}: 1 package of ${ENGINE_VERSION}, ${setup}, install.sh, install.ps1 and SHA256SUMS\n` });
    const sums = readFileSync(path.join(downloads, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(sums.map((line) => line.split("  ")[1])).toEqual(["omg-win32-x64.tar.gz", setup, "install.sh", "install.ps1", "release-notes.json"]);
    const notesRaw = readFileSync(path.join(downloads, "release-notes.json"));
    expect(JSON.parse(notesRaw.toString("utf8"))).toMatchObject({ version: 2, appVersion: ENGINE_VERSION });
    expect(sums[4]).toBe(`${createHash("sha256").update(notesRaw).digest("hex")}  release-notes.json`);
  });
});

describe.skipIf(process.platform === "win32")("scripts/release.ts collect, what the Release workflow puts on a Release", () => {
  const release = (...args: string[]) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../scripts/release.ts"), "collect", downloads, ...args], { encoding: "utf8" });
  const tag = `v${ENGINE_VERSION}`;
  const platform = name.replace(/^omg-/, "");

  test("checks each package, adds the install scripts and SHA256SUMS, and install.sh installs from the result", () => {
    makePackage(ENGINE_VERSION);
    expect(release("--tag", tag, "--platforms", platform)).toMatchObject({ status: 0, stdout: `${downloads}: 1 package of ${ENGINE_VERSION}, install.sh, install.ps1 and SHA256SUMS\n` });
    const sums = readFileSync(path.join(downloads, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(sums.map((line) => line.split("  ")[1])).toEqual([`${name}.tar.gz`, "install.sh", "install.ps1", "release-notes.json"]);
    const notesRaw = readFileSync(path.join(downloads, "release-notes.json"));
    expect(JSON.parse(notesRaw.toString("utf8"))).toMatchObject({ version: 2, appVersion: ENGINE_VERSION });
    expect(sums[3]).toBe(`${createHash("sha256").update(notesRaw).digest("hex")}  release-notes.json`);
    expect(sums[0]).toBe(readFileSync(path.join(downloads, `${name}.tar.gz.sha256`), "utf8").trim());
    shell = "sh";
    expect(install()).toMatchObject({ code: 0, stdout: expect.stringContaining(`Installed omg ${ENGINE_VERSION} (protocol 1)`) });
  });

  test("refuses a tag that isn't this version, a package of another version or a damaged one, and a missing platform", () => {
    makePackage("0.0.1");
    expect(release("--tag", "v0.0.1", "--platforms", platform)).toMatchObject({ status: 1, stderr: expect.stringContaining(`the tag v0.0.1 doesn't match this checkout: engine ${ENGINE_VERSION}`) });
    expect(release("--tag", tag, "--platforms", platform)).toMatchObject({ status: 1, stderr: `release: ${name}.tar.gz is version 0.0.1, not ${ENGINE_VERSION}.\n` });
    makePackage(ENGINE_VERSION);
    writeFileSync(path.join(downloads, `${name}.tar.gz`), "damaged");
    expect(release("--tag", tag, "--platforms", platform)).toMatchObject({ status: 1, stderr: `release: ${name}.tar.gz doesn't match its .sha256.\n` });
    makePackage(ENGINE_VERSION);
    expect(release("--tag", tag)).toMatchObject({ status: 1, stderr: expect.stringContaining("darwin-arm64 has no OhMyGame-") });
    expect(existsSync(path.join(downloads, "SHA256SUMS"))).toBe(false);
  });

  test("generates macos-update.json for each native Mac build with optional mirror URL and optional signatures", () => {
    const base = `https://example.test/${tag}`;
    const hashes: Record<string, string> = {};
    for (const targetArch of ["arm64", "x64"]) {
      const { hash } = makeMacPackage(ENGINE_VERSION, { arch: targetArch });
      hashes[targetArch] = hash;
      writeFileSync(path.join(downloads, `OhMyGame-${ENGINE_VERSION}-${targetArch}.dmg`), `${targetArch} dmg`);
    }
    // Works without --mac-update-base or .sig (e.g. GitHub Releases fallback or unprovisioned signing keys).
    const args = ["--tag", tag, "--platforms", "darwin-arm64,darwin-x64"];
    expect(release(...args)).toMatchObject({ status: 0 });
    expect(JSON.parse(readFileSync(path.join(downloads, "macos-update.json"), "utf8"))).toEqual({
      version: ENGINE_VERSION,
      platforms: {
        "darwin-aarch64": { file: `OhMyGame-${ENGINE_VERSION}-arm64.app.tar.gz`, sha256: hashes.arm64 },
        "darwin-x86_64": { file: `OhMyGame-${ENGINE_VERSION}-x64.app.tar.gz`, sha256: hashes.x64 },
      },
    });
    // Rejects non-HTTPS --mac-update-base.
    expect(release(...args, "--mac-update-base", "http://example.test").status).toBe(1);
    // Rejects a mixed signed/unsigned macOS release.
    writeFileSync(path.join(downloads, `OhMyGame-${ENGINE_VERSION}-arm64.app.tar.gz.sig`), "arm64 sig\n");
    expect(release(...args, "--mac-update-base", base)).toMatchObject({ status: 1, stderr: expect.stringContaining("missing a .sig") });
    // Includes versioned url and signature when provided.
    for (const targetArch of ["arm64", "x64"]) {
      writeFileSync(path.join(downloads, `OhMyGame-${ENGINE_VERSION}-${targetArch}.app.tar.gz.sig`), `${targetArch} sig\n`);
    }
    expect(release(...args, "--mac-update-base", base)).toMatchObject({ status: 0 });
    expect(JSON.parse(readFileSync(path.join(downloads, "macos-update.json"), "utf8"))).toEqual({
      version: ENGINE_VERSION,
      platforms: {
        "darwin-aarch64": { file: `OhMyGame-${ENGINE_VERSION}-arm64.app.tar.gz`, sha256: hashes.arm64, url: `${base}/OhMyGame-${ENGINE_VERSION}-arm64.app.tar.gz`, signature: "arm64 sig" },
        "darwin-x86_64": { file: `OhMyGame-${ENGINE_VERSION}-x64.app.tar.gz`, sha256: hashes.x64, url: `${base}/OhMyGame-${ENGINE_VERSION}-x64.app.tar.gz`, signature: "x64 sig" },
      },
    });
    expect(readFileSync(path.join(downloads, "SHA256SUMS"), "utf8")).toContain("  macos-update.json\n");
  });
});

// It runs on macOS only, with macOS paths.
describe.skipIf(process.platform === "win32")("scripts/sign.ts, the release's macOS signing", () => {
  const root = "/build/omg-darwin-arm64";
  const app = `${root}/OhMyGame.app`;
  /** Answers as codesign, ditto and notarytool do; `node` is what codesign says about Contents/Resources/omg/node. */
  function tools(answers: { node: string; notarized: string }) {
    const calls: string[] = [];
    const run = (command: string, args: string[]): Ran => {
      calls.push(`${command} ${args.map((arg) => (arg.includes("omg-sign-") ? path.basename(arg) : arg)).join(" ")}`);
      if (command === "codesign" && args[0] === "-dvv") return { status: 0, stdout: "", stderr: answers.node };
      if (args[0] === "notarytool" && args[1] === "submit") return { status: answers.notarized === "Accepted" ? 0 : 1, stdout: JSON.stringify({ id: "abc-123", status: answers.notarized }), stderr: "" };
      if (args[0] === "notarytool" && args[1] === "log") return { status: 0, stdout: '{"issues":[{"message":"The binary is not signed."}]}', stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    return { calls, run };
  }
  const env = { OMG_CODESIGN_IDENTITY: "Developer ID Application: Example (TEAM1)", OMG_NOTARY_PROFILE: "omg-notary" };
  const sign = "--force --options runtime --timestamp --sign Developer ID Application: Example (TEAM1)";

  test("a local build signs the inner CLI and the app ad hoc", () => {
    const { calls, run } = tools({ node: "", notarized: "Accepted" });
    signMac(app, { env: {}, run, nativeModules: [] });
    expect(calls).toContain(`codesign --force --sign - ${app}/Contents/MacOS/omg`);
    expect(calls).toContain(`codesign --verify --strict --deep ${app}`);
    expect(calls.join("\n")).not.toContain("notarytool");
  });

  test("signs inner code before the app, preserves Node's Developer ID, and notarizes both deliveries", () => {
    const { calls, run } = tools({ node: "Authority=Developer ID Application: Node.js Foundation (HX7739G8FX)", notarized: "Accepted" });
    const module = `${app}/Contents/Resources/omg/native.node`;
    const dmg = `${root}/OhMyGame.dmg`;
    signMac(app, { env, run, nativeModules: [module] });
    signMac(dmg, { env, run });
    expect(calls).toEqual([
      `codesign -dvv ${app}/Contents/Resources/omg/node`,
      `codesign ${sign} ${module}`,
      `codesign ${sign} ${app}/Contents/MacOS/omg`,
      `codesign ${sign} --entitlements app.entitlements ${app}`,
      `codesign --verify --strict --deep ${app}`,
      `ditto -c -k --keepParent ${app} OhMyGame.zip`,
      "xcrun notarytool submit OhMyGame.zip --keychain-profile omg-notary --wait --output-format json",
      `xcrun stapler staple ${app}`,
      `xcrun stapler validate ${app}`,
      `codesign ${sign} ${dmg}`,
      `codesign --verify --strict ${dmg}`,
      `xcrun notarytool submit ${dmg} --keychain-profile omg-notary --wait --output-format json`,
      `xcrun stapler staple ${dmg}`,
      `xcrun stapler validate ${dmg}`,
    ]);
  });

  test("signs a Node without Developer ID with V8's entitlements and reports Apple rejection", () => {
    const { calls, run } = tools({ node: "code object is not signed at all", notarized: "Invalid" });
    expect(() => signMac(app, { env, run, nativeModules: [] })).toThrow('Apple didn\'t notarize OhMyGame.app (Invalid):\n{"issues":[{"message":"The binary is not signed."}]}');
    expect(calls[1]).toBe(`codesign ${sign} --entitlements node.entitlements ${app}/Contents/Resources/omg/node`);
    expect(calls.at(-1)).toBe("xcrun notarytool log abc-123 --keychain-profile omg-notary");
  });

  test("macBundleVersion produces valid monotonic 3-part CFBundleVersion for 3-part and 4-part betas", () => {
    expect(macBundleVersion("0.0.0-beta.6")).toEqual({ shortVersion: "0.0.0", bundleVersion: "0.0.6000" });
    expect(macBundleVersion("0.0.0-beta.6.1")).toEqual({ shortVersion: "0.0.0", bundleVersion: "0.0.6001" });
    expect(macBundleVersion("0.0.0-beta.6.12")).toEqual({ shortVersion: "0.0.0", bundleVersion: "0.0.6012" });
    expect(macBundleVersion("0.0.0-beta.10")).toEqual({ shortVersion: "0.0.0", bundleVersion: "0.0.10000" });
    expect(macBundleVersion("0.1.0")).toEqual({ shortVersion: "0.1.0", bundleVersion: "0.1.0" });
    expect(macBundleVersion("1.2.3")).toEqual({ shortVersion: "1.2.3", bundleVersion: "1.2.3" });
  });
});

describe("scripts/package.ts, sourcemap exclusion", () => {
  test("noSourceMaps filters .map files during cpSync and assertNoSourceMaps rejects any stray .map files", () => {
    const src = path.join(temp, "src");
    const dest = path.join(temp, "dest");
    mkdirSync(path.join(src, "web/assets"), { recursive: true });
    mkdirSync(path.join(src, "node_modules/pkg/theme"), { recursive: true });
    writeFileSync(path.join(src, "web/index.html"), "<!doctype html>\n");
    writeFileSync(path.join(src, "web/assets/index.js"), "console.log(1);\n");
    writeFileSync(path.join(src, "web/assets/index.js.map"), "{}");
    writeFileSync(path.join(src, "node_modules/pkg/theme/theme.js"), "export {};\n");
    writeFileSync(path.join(src, "node_modules/pkg/theme/theme.d.ts.map"), "{}");

    expect(() => assertNoSourceMaps(src)).toThrow(/node_modules\/pkg\/theme\/theme\.d\.ts\.map\n  web\/assets\/index\.js\.map/);

    cpSync(src, dest, { recursive: true, filter: noSourceMaps });
    expect(() => assertNoSourceMaps(dest)).not.toThrow();
    expect(existsSync(path.join(dest, "web/index.html"))).toBe(true);
    expect(existsSync(path.join(dest, "web/assets/index.js"))).toBe(true);
    expect(existsSync(path.join(dest, "node_modules/pkg/theme/theme.js"))).toBe(true);
    expect(existsSync(path.join(dest, "web/assets/index.js.map"))).toBe(false);
    expect(existsSync(path.join(dest, "node_modules/pkg/theme/theme.d.ts.map"))).toBe(false);
  });

  test("linuxMuslTarget, assertStaticElf, and createTarGz enforce portable Linux packaging", () => {
    expect(linuxMuslTarget("linux", "x64")).toBe("x86_64-unknown-linux-musl");
    expect(linuxMuslTarget("linux", "arm64")).toBe("aarch64-unknown-linux-musl");
    expect(linuxMuslTarget("darwin", "arm64")).toBeUndefined();
    expect(linuxMuslTarget("win32", "x64")).toBeUndefined();

    expect(linuxTarOwnerFlags("tar (GNU tar) 1.35\n")).toEqual(["--owner=0", "--group=0", "--numeric-owner"]);
    expect(linuxTarOwnerFlags("bsdtar 3.7.4 - libarchive 3.7.4\n")).toEqual(["--uid", "0", "--gid", "0", "--uname", "", "--gname", ""]);
    expect(linuxTarOwnerFlags("tar (busybox) 1.36.1\n")).toEqual([]);
    expect(linuxTarOwnerFlags("")).toEqual([]);

    expect(() => ensureRustTarget("x86_64-unknown-linux-musl", () => ({ status: 0, stdout: "x86_64-unknown-linux-gnu\nx86_64-unknown-linux-musl\n" }))).not.toThrow();
    expect(() => ensureRustTarget("x86_64-unknown-linux-musl", () => ({ status: 0, stdout: "x86_64-unknown-linux-gnu\n" }))).toThrow(/rustup target add x86_64-unknown-linux-musl/);
    expect(() => ensureRustTarget("x86_64-unknown-linux-musl", () => ({ status: null }))).not.toThrow();

    const makeElf = (programHeaderTypes: number[]): Buffer => {
      const phoff = 64;
      const phentsize = 56;
      const buf = Buffer.alloc(phoff + programHeaderTypes.length * phentsize);
      buf[0] = 0x7f;
      buf[1] = 0x45;
      buf[2] = 0x4c;
      buf[3] = 0x46;
      buf[4] = 2; // ELF64
      buf[5] = 1; // little-endian
      buf.writeBigUInt64LE(BigInt(phoff), 32);
      buf.writeUInt16LE(phentsize, 54);
      buf.writeUInt16LE(programHeaderTypes.length, 56);
      programHeaderTypes.forEach((type, i) => buf.writeUInt32LE(type, phoff + i * phentsize));
      return buf;
    };

    const staticElf = path.join(temp, "omg-static");
    const dynamicElf = path.join(temp, "omg-dynamic");
    const notElf = path.join(temp, "not-elf");
    writeFileSync(staticElf, makeElf([1, 2])); // PT_LOAD + PT_DYNAMIC (static-PIE), no PT_INTERP
    writeFileSync(dynamicElf, makeElf([1, 3, 2])); // PT_INTERP -> dynamically linked
    writeFileSync(notElf, "#!/bin/sh\n");

    expect(() => assertStaticElf(staticElf)).not.toThrow();
    expect(() => assertStaticElf(dynamicElf)).toThrow(/PT_INTERP/);
    expect(() => assertStaticElf(notElf)).toThrow(/not an ELF/);

    if (process.platform !== "win32") {
      const packDir = path.join(temp, "pack-owner");
      mkdirSync(packDir, { recursive: true });
      writeFileSync(path.join(packDir, "hello.txt"), "hi\n");
      const archive = path.join(temp, "portable.tar.gz");
      const packed = createTarGz(packDir, archive, ["hello.txt"]);
      expect(packed.status).toBe(0);
      const listing = spawnSync(TAR, ["-tvzf", archive], { encoding: "utf8" });
      expect(listing.status).toBe(0);
      // macOS bsdtar prints `0      0`, GNU tar prints `root/root` or `0/0`.
      expect(listing.stdout).toMatch(/\b(?:0\s+0|0\/0|root\/root)\b/);
    }
  });

  test("staleR2Releases keeps latest/, newest three version folders, current tag, and live manifest targets", () => {
    const prefix = "desktop/omg/";
    const objects = [
      // Legacy beta.5.15 and latest/ must never be touched.
      { Key: "desktop/latest.yml", LastModified: "2026-12-01T00:00:00Z" },
      { Key: "desktop/OhMyGame-0.0.0-beta.5.15-arm64.dmg", LastModified: "2026-12-01T00:00:00Z" },
      { Key: "desktop/omg/latest/SHA256SUMS", LastModified: "2026-12-02T00:00:00Z" },
      { Key: "desktop/omg/v0.0.0-beta.6/SHA256SUMS", LastModified: "2026-12-17T00:00:00Z" },
      { Key: "desktop/omg/v0.0.0-beta.6.1/SHA256SUMS", LastModified: "2026-12-18T00:00:00Z" },
      { Key: "desktop/omg/v0.0.0-beta.6.2/SHA256SUMS", LastModified: "2026-12-19T00:00:00Z" },
      { Key: "desktop/omg/v0.0.0-beta.6.3/SHA256SUMS", LastModified: "2026-12-20T00:00:00Z" },
      { Key: "desktop/omg/v0.0.0-beta.6.4/SHA256SUMS", LastModified: "2026-12-21T00:00:00Z" },
    ];

    // Normal 5-version rotation: keeps newest 3 (6.4, 6.3, 6.2), prunes 6.1 and 6.
    expect(staleR2Releases(objects, { prefix, currentTag: "v0.0.0-beta.6.4", protectedTags: ["0.0.0-beta.6.3"] })).toEqual([
      "v0.0.0-beta.6.1",
      "v0.0.0-beta.6",
    ]);

    // Multiple unpublished draft tags keep the union of newest three (6.4, 6.3, 6.2) and the live release (beta.6).
    expect(staleR2Releases(objects, { prefix, currentTag: "v0.0.0-beta.6.4", protectedTags: ["v0.0.0-beta.6"] })).toEqual([
      "v0.0.0-beta.6.1",
    ]);

    // Fewer than 3 releases prunes nothing.
    expect(
      staleR2Releases(
        [
          { Key: "desktop/omg/v0.0.0-beta.6/SHA256SUMS", LastModified: "2026-12-17T00:00:00Z" },
          { Key: "desktop/omg/v0.0.0-beta.6.1/SHA256SUMS", LastModified: "2026-12-18T00:00:00Z" },
        ],
        { prefix, currentTag: "v0.0.0-beta.6.1" },
      ),
    ).toEqual([]);

    // Protected tags are never deleted even if more than `keep` tags are protected; newest `keep` also remain intact.
    expect(
      staleR2Releases(objects, {
        prefix,
        currentTag: "v0.0.0-beta.6.4",
        protectedTags: ["v0.0.0-beta.6", "v0.0.0-beta.6.1", "v0.0.0-beta.6.2"],
        keep: 3,
      }),
    ).toEqual([]);

    expect(normalizeReleaseTag("0.0.0-beta.6.2\n")).toBe("v0.0.0-beta.6.2");
    expect(normalizeReleaseTag("v0.0.0-beta.6.2")).toBe("v0.0.0-beta.6.2");
    expect(normalizeReleaseTag("latest")).toBeUndefined();
    expect(normalizeReleaseTag("../etc")).toBeUndefined();

    expect(
      tagsFromMacUpdateManifest(
        JSON.stringify({
          version: "0.0.0-beta.6.2",
          platforms: {
            "darwin-aarch64": { url: "https://updates.ohmygame.ai/desktop/omg/v0.0.0-beta.6.1/OhMyGame-0.0.0-beta.6.1-arm64.app.tar.gz" },
          },
        }),
      ),
    ).toEqual(["v0.0.0-beta.6.2", "v0.0.0-beta.6.1"]);
  });
});
