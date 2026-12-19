// Sign nested executables before the app and notarize each independently distributed macOS artifact (.app and .dmg).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Converts a semver string into valid Apple `CFBundleShortVersionString` and monotonic 3-integer `CFBundleVersion`. */
export function macBundleVersion(version: string): { shortVersion: string; bundleVersion: string } {
  const clean = version.trim().replace(/^v/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[a-z]+\.(\d+)(?:\.(\d+))?)?/i.exec(clean);
  if (!match) {
    const shortVersion = clean.split(/[-+]/, 1)[0] || "0.0.0";
    return { shortVersion, bundleVersion: shortVersion };
  }
  const [, major, minor, patch, preA, preB] = match;
  const shortVersion = `${major}.${minor}.${patch}`;
  if (major === "0" && minor === "0" && patch === "0" && preA !== undefined) {
    return { shortVersion, bundleVersion: `0.0.${Number(preA) * 1000 + Number(preB ?? 0)}` };
  }
  return { shortVersion, bundleVersion: shortVersion };
}

export interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}
type Run = (command: string, args: string[]) => Ran;

const defaultRun: Run = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error ? String(result.error) : "") };
};

/** What V8 needs under the hardened runtime: Node's own entitlements. */
const NODE_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
</dict>
</plist>
`;

/** Media-capture entitlements for the hardened macOS desktop bundle, separate from Node's V8 entitlements. */
const APP_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.device.camera</key><true/>
  <key>com.apple.security.device.audio-input</key><true/>
</dict>
</plist>
`;

/** Signs a macOS `.app` (nested code first, ad hoc when no Developer ID is given) or `.dmg`, notarizing when configured. */
export function signMac(artifact: string, options: { env?: NodeJS.ProcessEnv; run?: Run; nativeModules?: string[] } = {}): string[] {
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRun;
  const identity = env.OMG_CODESIGN_IDENTITY;
  const app = artifact.endsWith(".app");
  if (!app && !identity) return [];
  const must = (command: string, args: string[]) => {
    const result = run(command, args);
    if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status}):\n${`${result.stdout}${result.stderr}`.trim().slice(-2000)}`);
  };
  const sign = identity
    ? ["--force", "--options", "runtime", "--timestamp", "--sign", identity, ...(env.OMG_CODESIGN_KEYCHAIN ? ["--keychain", env.OMG_CODESIGN_KEYCHAIN] : [])]
    : ["--force", "--sign", "-"];
  const did: string[] = [];
  const temp = mkdtempSync(path.join(os.tmpdir(), "omg-sign-"));
  try {
    if (app) {
      const macos = path.join(artifact, "Contents/MacOS");
      const resources = path.join(artifact, "Contents/Resources/omg");
      const node = path.join(resources, "node");
      const signer = /^Authority=(Developer ID Application: .+)$/m.exec(run("codesign", ["-dvv", node]).stderr)?.[1];
      if (signer) did.push(`Node keeps its signature (${signer})`);
      else {
        const entitlements = path.join(temp, "node.entitlements");
        writeFileSync(entitlements, NODE_ENTITLEMENTS);
        must("codesign", [...sign, "--entitlements", entitlements, node]);
      }
      const modules =
        options.nativeModules ??
        readdirSync(resources, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && /\.(node|dylib|so)$/.test(entry.name))
          .map((entry) => path.join(entry.parentPath, entry.name));
      for (const file of modules) must("codesign", [...sign, file]);
      must("codesign", [...sign, path.join(macos, "omg")]);
    }
    const appArgs: string[] = [];
    if (app && identity) {
      const appEntitlements = path.join(temp, "app.entitlements");
      writeFileSync(appEntitlements, APP_ENTITLEMENTS);
      appArgs.push("--entitlements", appEntitlements);
    }
    must("codesign", [...sign, ...appArgs, artifact]);
    must("codesign", ["--verify", "--strict", ...(app ? ["--deep"] : []), artifact]);
    did.push(`signed ${path.basename(artifact)}`);

    if (identity && env.OMG_NOTARY_PROFILE) {
      const submit = app ? path.join(temp, "OhMyGame.zip") : artifact;
      if (app) must("ditto", ["-c", "-k", "--keepParent", artifact, submit]);
      const key = ["--keychain-profile", env.OMG_NOTARY_PROFILE, ...(env.OMG_CODESIGN_KEYCHAIN ? ["--keychain", env.OMG_CODESIGN_KEYCHAIN] : [])];
      const submitted = run("xcrun", ["notarytool", "submit", submit, ...key, "--wait", "--output-format", "json"]);
      let answer: { id?: string; status?: string } = {};
      try {
        answer = JSON.parse(submitted.stdout);
      } catch {}
      if (submitted.status !== 0 || answer.status !== "Accepted") {
        const log = answer.id ? run("xcrun", ["notarytool", "log", answer.id, ...key]).stdout.trim().slice(-3000) : "";
        throw new Error(`Apple didn't notarize ${path.basename(artifact)} (${answer.status ?? `exit ${submitted.status}`}):\n${log || `${submitted.stdout}${submitted.stderr}`.trim().slice(-2000)}`);
      }
      must("xcrun", ["stapler", "staple", artifact]);
      must("xcrun", ["stapler", "validate", artifact]);
      did.push(`notarized and stapled ${path.basename(artifact)} (${answer.id})`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return did;
}
