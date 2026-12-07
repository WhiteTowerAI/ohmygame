// Signs a macOS package with the team's Developer ID and notarizes it, when the build is given them (the release
// workflow takes them from secrets; see docs/maintaining.md). Without them the package keeps the ad hoc signatures
// `bun run package` gives: those run where they were built and after install.sh (curl doesn't mark downloads for
// Gatekeeper), but a browser download of the app is refused as damaged.
//
//   OMG_CODESIGN_IDENTITY   the certificate's name, "Developer ID Application: <team> (<id>)", in a keychain
//   OMG_CODESIGN_KEYCHAIN   that keychain, if it isn't on the search list
//   OMG_NOTARY_PROFILE      a notarytool profile in that keychain (`xcrun notarytool store-credentials`, from an
//                           Apple ID and app-specific password or an API key): notarizes the package and staples
//                           the ticket to the app
//
// Signed: bin/omg and the app, with the hardened runtime and a timestamp, as notarization needs. The Node in
// lib/omg/ keeps its own Developer ID signature (Node.js's); a Node without one is signed here with the
// entitlements V8 needs to compile code.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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

/**
 * Signs (and notarizes, given a key) the package folder `root`; `app` is its app bundle, if it has one. Says what it
 * did, one line a step; nothing when no identity is given.
 */
export function signMac(root: string, options: { app?: string; env?: NodeJS.ProcessEnv; run?: Run } = {}): string[] {
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRun;
  const identity = env.OMG_CODESIGN_IDENTITY;
  if (!identity) return [];
  const must = (command: string, args: string[]) => {
    const result = run(command, args);
    if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status}):\n${`${result.stdout}${result.stderr}`.trim().slice(-2000)}`);
    return result;
  };
  const sign = ["--force", "--options", "runtime", "--timestamp", "--sign", identity, ...(env.OMG_CODESIGN_KEYCHAIN ? ["--keychain", env.OMG_CODESIGN_KEYCHAIN] : [])];
  const did: string[] = [];
  const temp = mkdtempSync(path.join(os.tmpdir(), "omg-sign-"));
  try {
    const node = path.join(root, "lib/omg/node");
    const nodeSigner = /^Authority=(Developer ID Application: .+)$/m.exec(run("codesign", ["-dvv", node]).stderr)?.[1];
    if (nodeSigner) did.push(`lib/omg/node keeps its signature (${nodeSigner})`);
    else {
      const entitlements = path.join(temp, "node.entitlements");
      writeFileSync(entitlements, NODE_ENTITLEMENTS);
      must("codesign", [...sign, "--entitlements", entitlements, node]);
      did.push("signed lib/omg/node");
    }
    must("codesign", [...sign, path.join(root, "bin/omg")]);
    did.push("signed bin/omg");
    if (options.app) {
      must("codesign", [...sign, options.app]);
      did.push(`signed ${path.basename(options.app)}`);
    }
    for (const file of [path.join(root, "bin/omg"), ...(options.app ? [options.app] : [])]) must("codesign", ["--verify", "--strict", file]);

    if (env.OMG_NOTARY_PROFILE) {
      // Notarization takes a zip, not a .tar.gz; the ticket it issues covers what was in it.
      const zip = path.join(temp, `${path.basename(root)}.zip`);
      must("ditto", ["-c", "-k", "--keepParent", root, zip]);
      const key = ["--keychain-profile", env.OMG_NOTARY_PROFILE, ...(env.OMG_CODESIGN_KEYCHAIN ? ["--keychain", env.OMG_CODESIGN_KEYCHAIN] : [])];
      const submitted = run("xcrun", ["notarytool", "submit", zip, ...key, "--wait", "--output-format", "json"]);
      let answer: { id?: string; status?: string } = {};
      try {
        answer = JSON.parse(submitted.stdout);
      } catch {}
      if (submitted.status !== 0 || answer.status !== "Accepted") {
        const log = answer.id ? run("xcrun", ["notarytool", "log", answer.id, ...key]).stdout.trim().slice(-3000) : "";
        throw new Error(`Apple didn't notarize the package (${answer.status ?? `exit ${submitted.status}`}):\n${log || `${submitted.stdout}${submitted.stderr}`.trim().slice(-2000)}`);
      }
      did.push(`notarized (${answer.id})`);
      if (options.app) {
        must("xcrun", ["stapler", "staple", options.app]);
        did.push(`stapled the ticket to ${path.basename(options.app)}`);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return did;
}
