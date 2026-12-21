// `bun run release <package|collect> --tag vX.Y.Z …`: the steps .github/workflows/release.yml runs when a tag is
// pushed, kept here so the same thing can be tried on one computer.
//
//   release package --tag v0.2.0 [--out dir]
//       Checks that the tag names this version across engine, CLI and desktop, then packages this platform with
//       `bun run package` into --out (DMG + update archive on macOS, tarball elsewhere).
//   release collect <folder> --tag v0.2.0 [--platforms darwin-arm64,linux-x64] [--mac-update-base https://...]
//       <folder> holds the platform artifacts. Checks each archive against its SHA-256 and version, builds
//       macos-update.json (with optional versioned mirror URL and minisign signature), adds install.sh / install.ps1,
//       and writes SHA256SUMS.
//
// Signing is the package's (scripts/sign.ts, when the team's Developer ID is given). The workflow makes a draft
// Release; the maintainer publishes it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { buildRepoReleaseNotes, writeGithubReleaseBody } from "./release-notes.ts";
import { setupName } from "./setup.ts";

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
const repo = path.resolve(import.meta.dirname, "..");

function fail(message: string): never {
  process.stderr.write(`release: ${message}\n`);
  process.exit(1);
}

/** The version a tag names, if it matches engine, CLI, and desktop shell versions. */
function versionOf(tag: string | undefined): string {
  if (!tag) fail("--tag is needed, like --tag v0.2.0.");
  const version = tag.replace(/^v/, "");
  const cli = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(repo, "crates/omg/Cargo.toml"), "utf8"))?.[1];
  const desktop = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(repo, "apps/desktop/Cargo.toml"), "utf8"))?.[1];
  const config = JSON.parse(readFileSync(path.join(repo, "apps/desktop/tauri.conf.json"), "utf8")) as { version: string };
  if (version !== ENGINE_VERSION || version !== cli || version !== desktop || version !== config.version) {
    fail(`the tag ${tag} doesn't match this checkout: engine ${ENGINE_VERSION}, CLI ${cli}, desktop Cargo ${desktop}, Tauri ${config.version}.`);
  }
  return version;
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function collect(folder: string, version: string, platforms: string[], macUpdateBase: string | undefined, githubBodyFile: string | undefined) {
  if (macUpdateBase !== undefined && !macUpdateBase.startsWith("https://")) {
    fail("--mac-update-base must be an HTTPS URL.");
  }
  try {
    if (githubBodyFile) writeGithubReleaseBody(path.resolve(githubBodyFile), version);
    else buildRepoReleaseNotes(version, { strict: true });
  } catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
  }
  const mac: Record<string, { file: string; sha256: string; url?: string; signature?: string }> = {};
  const sums: string[] = [];
  for (const platform of platforms) {
    if (!PLATFORMS.includes(platform)) fail(`Unknown platform ${platform}.`);
    if (platform.startsWith("darwin-")) {
      const arch = platform.endsWith("-arm64") ? "arm64" : "x64";
      const base = `OhMyGame-${version}-${arch}`;
      const dmg = `${base}.dmg`;
      const archive = `${base}.app.tar.gz`;
      const versionFile = `omg-${platform}.version`;
      const missing = [dmg, archive, `${archive}.sha256`, versionFile].filter((file) => !existsSync(path.join(folder, file)));
      if (missing.length) fail(`${platform} has no ${missing.join(", ")} in ${folder}.`);
      const archiveHash = sha256(path.join(folder, archive));
      if (readFileSync(path.join(folder, `${archive}.sha256`), "utf8").split(/\s+/)[0] !== archiveHash) {
        fail(`${archive} doesn't match its .sha256.`);
      }
      const built = readFileSync(path.join(folder, versionFile), "utf8").trim();
      if (built !== version) fail(`${archive} is version ${built}, not ${version}.`);
      const sigFile = `${archive}.sig`;
      const signature = existsSync(path.join(folder, sigFile)) ? readFileSync(path.join(folder, sigFile), "utf8").trim() : undefined;
      if (existsSync(path.join(folder, sigFile)) && !signature) fail(`${sigFile} is empty.`);
      mac[arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64"] = {
        file: archive,
        sha256: archiveHash,
        ...(macUpdateBase ? { url: `${macUpdateBase.replace(/\/+$/, "")}/${archive}` } : {}),
        ...(signature ? { signature } : {}),
      };
      sums.push(`${sha256(path.join(folder, dmg))}  ${dmg}`);
      sums.push(`${archiveHash}  ${archive}`);
      if (signature) sums.push(`${sha256(path.join(folder, sigFile))}  ${sigFile}`);
      continue;
    }
    const archive = `omg-${platform}.tar.gz`;
    const missing = [archive, `${archive}.sha256`, `omg-${platform}.version`].filter((file) => !existsSync(path.join(folder, file)));
    if (missing.length) fail(`${platform} has no ${missing.join(", ")} in ${folder}.`);
    const hash = sha256(path.join(folder, archive));
    if (readFileSync(path.join(folder, `${archive}.sha256`), "utf8").split(/\s+/)[0] !== hash) fail(`${archive} doesn't match its .sha256.`);
    const built = readFileSync(path.join(folder, `omg-${platform}.version`), "utf8").trim();
    if (built !== version) fail(`${archive} is version ${built}, not ${version}.`);
    sums.push(`${hash}  ${archive}`);
  }
  if (platforms.includes("win32-x64")) {
    const setup = setupName(version);
    const missing = [setup, `${setup}.sha256`].filter((file) => !existsSync(path.join(folder, file)));
    if (missing.length) fail(`win32-x64 has no ${missing.join(", ")} in ${folder}.`);
    const hash = sha256(path.join(folder, setup));
    if (readFileSync(path.join(folder, `${setup}.sha256`), "utf8").split(/\s+/)[0] !== hash) fail(`${setup} doesn't match its .sha256.`);
    sums.push(`${hash}  ${setup}`);
  }
  for (const installer of ["install.sh", "install.ps1"]) {
    copyFileSync(path.join(repo, installer), path.join(folder, installer));
    sums.push(`${sha256(path.join(folder, installer))}  ${installer}`);
  }
  if (Object.keys(mac).length) {
    const signed = Object.values(mac).filter((entry) => entry.signature).length;
    if (signed > 0 && signed < Object.keys(mac).length) {
      fail("some macOS archives are signed and others are missing a .sig file.");
    }
    const manifest = "macos-update.json";
    writeFileSync(path.join(folder, manifest), `${JSON.stringify({ version, platforms: mac }, null, 2)}\n`);
    sums.push(`${sha256(path.join(folder, manifest))}  ${manifest}`);
  }
  writeFileSync(path.join(folder, "SHA256SUMS"), `${sums.join("\n")}\n`);
  const extra = platforms.includes("win32-x64") ? `, ${setupName(version)}` : "";
  process.stdout.write(`${folder}: ${platforms.length} package${platforms.length === 1 ? "" : "s"} of ${version}${extra}, install.sh, install.ps1 and SHA256SUMS\n`);
}

{
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tag: { type: "string" },
      out: { type: "string" },
      platforms: { type: "string" },
      "mac-update-base": { type: "string" },
      "github-body": { type: "string" },
    },
  });
  const [command, folder] = positionals;
  if (command === "package") {
    const version = versionOf(values.tag);
    try {
      buildRepoReleaseNotes(version, { strict: true });
    } catch (cause) {
      fail(cause instanceof Error ? cause.message : String(cause));
    }
    const out = values.out ?? path.join(repo, "dist");
    const args = ["scripts/package.ts", "--version", version, ...(values.out ? ["--out", values.out] : []), ...(process.platform === "win32" ? ["--desktop"] : [])];
    const result = spawnSync(process.execPath, args, { cwd: repo, stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
    if (process.platform === "win32") {
      const setup = spawnSync(process.execPath, ["scripts/setup.ts", "--package", path.join(out, "omg-win32-x64"), "--out", out, "--version", version], { cwd: repo, stdio: "inherit" });
      process.exit(setup.status ?? 1);
    }
    process.exit(0);
  } else if (command === "collect" && folder) {
    collect(path.resolve(folder), versionOf(values.tag), values.platforms ? values.platforms.split(",") : PLATFORMS, values["mac-update-base"], values["github-body"]);
  } else {
    fail("use `release package --tag vX.Y.Z [--out dir]` or `release collect <folder> --tag vX.Y.Z [--platforms a,b]`.");
  }
}
