// install.sh against a small stand-in package in a fake HOME: installing, reinstalling over a running copy,
// a damaged download, someone else's `omg`, and uninstalling.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TAR } from "../packages/engine/src/core/process.ts";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { tauriBundleConfig } from "../scripts/setup.ts";
import { type Ran, signMac } from "../scripts/sign.ts";

const script = path.resolve(import.meta.dirname, "../install.sh");
const name = `omg-${process.platform}-${process.arch === "x64" ? "x64" : "arm64"}`;
let temp: string;
let home: string;
let downloads: string;
let log: string;

/** A package whose `omg` only writes down how it was called. */
function makePackage(version: string, options: { app?: boolean } = {}) {
  const folder = path.join(temp, "build", name);
  rmSync(folder, { recursive: true, force: true, maxRetries: 20 });
  mkdirSync(path.join(folder, "bin"), { recursive: true });
  if (options.app) mkdirSync(path.join(folder, "OhMyGame.app/Contents/MacOS"), { recursive: true });
  writeFileSync(path.join(folder, "bin/omg"), `#!/bin/sh\necho "${version} $*" >> "${log}"\n[ "$1" = --version ] && echo "omg ${version} (protocol 1)"\nexit 0\n`);
  chmodSync(path.join(folder, "bin/omg"), 0o755);
  const archive = path.join(downloads, `${name}.tar.gz`);
  spawnSync("tar", ["-czf", archive, "-C", path.join(temp, "build"), name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  writeFileSync(`${archive}.sha256`, `${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${name}.tar.gz\n`);
  writeFileSync(path.join(downloads, `${name}.version`), `${version}\n`);
}

/** sh, and dash where there is one (Debian and Ubuntu's sh): the script must stay plain POSIX. */
const shells = ["sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])];
let shell = "sh";

function install(...args: string[]) {
  const result = spawnSync(shell, [script, ...args], {
    encoding: "utf8",
    env: { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", TMPDIR: temp, OMG_DOWNLOAD_URL: downloads },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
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
    expect(spawnSync("ls", [temp], { encoding: "utf8" }).stdout.trim().split("\n").sort()).toEqual(["build", "calls.log", "downloads", "home"]);
  });

  test("installing again stops the running engine first and replaces the old copy", () => {
    makePackage("1.0.0");
    install();
    makePackage("1.1.0");
    expect(install()).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed omg 1.1.0") });
    expect(calls()).toContain("1.0.0 stop --no-start");
    expect(existsSync(`${data()}.old`)).toBe(false);
  });

  test("a damaged download changes nothing", () => {
    makePackage("1.0.0");
    install();
    makePackage("2.0.0");
    writeFileSync(path.join(downloads, `${name}.tar.gz.sha256`), `${"0".repeat(64)}  ${name}.tar.gz\n`);
    expect(install()).toMatchObject({ code: 1, stderr: "omg install: The download is damaged (its SHA-256 doesn't match). Nothing was changed.\n" });
    expect(spawnSync(link(), ["--version"], { encoding: "utf8" }).stdout).toContain("1.0.0");
    expect(calls()).not.toContain("1.0.0 stop --no-start");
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
    expect(calls()).toContain("1.0.0 stop --no-start");
    expect(existsSync(data())).toBe(false);
    expect(existsSync(link()) || existsSync(link("ohmygame"))).toBe(false);
    expect(existsSync(path.join(home, ".ohmygame/config.json"))).toBe(true);
    expect(install("--uninstall")).toMatchObject({ code: 0, stdout: `omg is not installed in ${data()}.\n` });
  });

  test("a package with the desktop app links it in ~/Applications, and only that link goes on uninstall", () => {
    const apps = path.join(home, "Applications");
    makePackage("1.0.0", { app: true });
    expect(install()).toMatchObject({ code: 0, stdout: expect.stringContaining(`The desktop app is in ${apps}.`) });
    expect(readlinkSync(path.join(apps, "OhMyGame.app"))).toBe(path.join(data(), "OhMyGame.app"));
    expect(install()).toMatchObject({ code: 0, stdout: expect.stringContaining(`The desktop app is in ${apps}.`) });
    expect(install("--uninstall")).toMatchObject({ code: 0 });
    expect(existsSync(path.join(apps, "OhMyGame.app"))).toBe(false);
    // Someone's own copy stays.
    mkdirSync(path.join(apps, "OhMyGame.app"));
    expect(install()).toMatchObject({ code: 0, stdout: expect.stringContaining("Left") });
    install("--uninstall");
    expect(existsSync(path.join(apps, "OhMyGame.app"))).toBe(true);
  });

  test("a missing package fails before touching anything", () => {
    expect(install()).toMatchObject({ code: 1, stderr: `omg install: No ${name}.tar.gz in ${downloads}.\n` });
    expect(existsSync(path.join(home, ".local"))).toBe(false);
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
    expect(install("-Uninstall")).toMatchObject({ status: 0, stdout: expect.stringContaining("Removed omg.") });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(path.join(temp, "Programs", "OhMyGame.lnk"))).toBe(false);
  }, 120_000);
});

describe("Windows NSIS installer builder (scripts/setup.ts)", () => {
  test("builds the Tauri v2 NSIS bundle config mapping bin/omg.exe, lib/omg, hooks, and optional signing", () => {
    const pkg = path.join(temp, "omg-win32-x64");
    const cfg = tauriBundleConfig({ packageDir: pkg, version: "0.2.0", signCmd: "signtool sign %1" }) as {
      version: string;
      bundle: {
        active: boolean;
        targets: string[];
        resources: Record<string, string>;
        windows: { signCommand?: string; nsis: { installMode: string; languages: string[]; installerIcon: string; installerHooks: string } };
      };
    };
    expect(cfg.version).toBe("0.2.0");
    expect(cfg.bundle.active).toBe(true);
    expect(cfg.bundle.targets).toEqual(["nsis"]);
    expect(cfg.bundle.resources).toEqual({
      [path.join(pkg, "bin", "omg.exe")]: "bin/omg.exe",
      [path.join(pkg, "lib", "omg")]: "lib/omg",
    });
    expect(cfg.bundle.windows.signCommand).toBe("signtool sign %1");
    expect(cfg.bundle.windows.nsis).toEqual({
      installMode: "currentUser",
      languages: ["English", "SimpChinese"],
      installerIcon: "icons/setup.ico",
      installerHooks: "nsis/hooks.nsh",
    });
  });

  test("release collect checks the Windows setup installer when win32-x64 is collected, while keeping install.ps1", () => {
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
    expect(sums.map((line) => line.split("  ")[1])).toEqual(["omg-win32-x64.tar.gz", setup, "install.sh", "install.ps1"]);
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
    expect(sums.map((line) => line.split("  ")[1])).toEqual([`${name}.tar.gz`, "install.sh", "install.ps1"]);
    expect(sums[0]).toBe(readFileSync(path.join(downloads, `${name}.tar.gz.sha256`), "utf8").trim());
    shell = "sh";
    expect(install()).toMatchObject({ code: 0, stdout: expect.stringContaining(`Installed omg ${ENGINE_VERSION} (protocol 1)`) });
  });

  test("refuses a tag that isn't this version, a package of another version or a damaged one, and a missing platform", () => {
    makePackage("0.0.1");
    expect(release("--tag", "v0.0.1", "--platforms", platform)).toMatchObject({ status: 1, stderr: expect.stringContaining(`the tag v0.0.1 doesn't match this checkout: the engine is ${ENGINE_VERSION}`) });
    expect(release("--tag", tag, "--platforms", platform)).toMatchObject({ status: 1, stderr: `release: ${name}.tar.gz is version 0.0.1, not ${ENGINE_VERSION}.\n` });
    makePackage(ENGINE_VERSION);
    writeFileSync(path.join(downloads, `${name}.tar.gz`), "damaged");
    expect(release("--tag", tag, "--platforms", platform)).toMatchObject({ status: 1, stderr: `release: ${name}.tar.gz doesn't match its .sha256.\n` });
    makePackage(ENGINE_VERSION);
    expect(release("--tag", tag)).toMatchObject({ status: 1, stderr: expect.stringMatching(/has no omg-[a-z0-9-]+\.tar\.gz/) });
    expect(existsSync(path.join(downloads, "SHA256SUMS"))).toBe(false);
  });
});

// It runs on macOS only, with macOS paths.
describe.skipIf(process.platform === "win32")("scripts/sign.ts, the release's macOS signing", () => {
  const root = "/build/omg-darwin-arm64";
  const app = `${root}/OhMyGame.app`;
  /** Answers as codesign, ditto and notarytool do; `node` is what codesign says about lib/omg/node. */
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

  test("without an identity it leaves the ad hoc signatures", () => {
    const { calls, run } = tools({ node: "", notarized: "Accepted" });
    expect(signMac(root, { app, env: {}, run })).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("signs omg and the app with the hardened runtime, keeps Node's own signature, notarizes and staples", () => {
    const { calls, run } = tools({ node: "Authority=Developer ID Application: Node.js Foundation (HX7739G8FX)\nAuthority=Apple Root CA", notarized: "Accepted" });
    expect(signMac(root, { app, env, run })).toEqual(["lib/omg/node keeps its signature (Developer ID Application: Node.js Foundation (HX7739G8FX))", "signed bin/omg", "signed OhMyGame.app", "notarized (abc-123)", "stapled the ticket to OhMyGame.app"]);
    expect(calls).toEqual([
      `codesign -dvv ${root}/lib/omg/node`,
      `codesign ${sign} ${root}/bin/omg`,
      `codesign ${sign} ${app}`,
      `codesign --verify --strict ${root}/bin/omg`,
      `codesign --verify --strict ${app}`,
      `ditto -c -k --keepParent ${root} omg-darwin-arm64.zip`,
      "xcrun notarytool submit omg-darwin-arm64.zip --keychain-profile omg-notary --wait --output-format json",
      `xcrun stapler staple ${app}`,
    ]);
  });

  test("signs a Node that has no Developer ID with V8's entitlements, and says why Apple refused", () => {
    const { calls, run } = tools({ node: "code object is not signed at all", notarized: "Invalid" });
    expect(() => signMac(root, { env, run })).toThrow('Apple didn\'t notarize the package (Invalid):\n{"issues":[{"message":"The binary is not signed."}]}');
    expect(calls[1]).toBe(`codesign ${sign} --entitlements node.entitlements ${root}/lib/omg/node`);
    expect(calls.at(-1)).toBe("xcrun notarytool log abc-123 --keychain-profile omg-notary");
  });
});
