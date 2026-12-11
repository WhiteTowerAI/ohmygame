// `bun run release <package|collect> --tag vX.Y.Z …`: the steps .github/workflows/release.yml runs when a tag is
// pushed, kept here so the same thing can be tried on one computer.
//
//   release package --tag v0.2.0 [--out dir]
//       Checks that the tag names this version of the engine and the CLI, then packages this platform with
//       `bun run package` (with the desktop app on macOS and Windows) into --out (dist/ by default).
//   release collect <folder> --tag v0.2.0 [--platforms darwin-arm64,linux-x64]
//       <folder> holds each platform's omg-<os>-<arch>.tar.gz, .tar.gz.sha256 and .version. Checks each archive
//       against its SHA-256 and version, adds install.sh, and writes SHA256SUMS: the folder is then what the
//       Release holds, and what install.sh and `omg update` download from (OMG_DOWNLOAD_URL can name it to try).
//
// Signing is the package's (scripts/sign.ts, when the team's Developer ID is given). The workflow makes a draft
// Release; the maintainer publishes it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { setupName } from "./setup.ts";

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
const repo = path.resolve(import.meta.dirname, "..");

function fail(message: string): never {
  process.stderr.write(`release: ${message}\n`);
  process.exit(1);
}

/** The version a tag names, if it is this checkout's: the engine's and the CLI's must both match. */
function versionOf(tag: string | undefined): string {
  if (!tag) fail("--tag is needed, like --tag v0.2.0.");
  const version = tag.replace(/^v/, "");
  const cli = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(repo, "crates/omg/Cargo.toml"), "utf8"))?.[1];
  if (version !== ENGINE_VERSION || version !== cli) fail(`the tag ${tag} doesn't match this checkout: the engine is ${ENGINE_VERSION} (packages/engine/src/core/version.ts), the CLI ${cli} (crates/omg/Cargo.toml). Change both, commit, and tag that.`);
  return version;
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function collect(folder: string, version: string, platforms: string[]) {
  const sums: string[] = [];
  for (const platform of platforms) {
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
  writeFileSync(path.join(folder, "SHA256SUMS"), `${sums.join("\n")}\n`);
  const extra = platforms.includes("win32-x64") ? `, ${setupName(version)}` : "";
  process.stdout.write(`${folder}: ${platforms.length} package${platforms.length === 1 ? "" : "s"} of ${version}${extra}, install.sh, install.ps1 and SHA256SUMS\n`);
}

{
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { tag: { type: "string" }, out: { type: "string" }, platforms: { type: "string" } } });
  const [command, folder] = positionals;
  if (command === "package") {
    const version = versionOf(values.tag);
    const out = values.out ?? path.join(repo, "dist");
    const args = ["scripts/package.ts", "--version", version, ...(values.out ? ["--out", values.out] : []), ...(process.platform === "darwin" || process.platform === "win32" ? ["--desktop"] : [])];
    const result = spawnSync(process.execPath, args, { cwd: repo, stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
    if (process.platform === "win32") {
      const setup = spawnSync(process.execPath, ["scripts/setup.ts", "--package", path.join(out, "omg-win32-x64"), "--out", out, "--version", version], { cwd: repo, stdio: "inherit" });
      process.exit(setup.status ?? 1);
    }
    process.exit(0);
  } else if (command === "collect" && folder) {
    collect(path.resolve(folder), versionOf(values.tag), values.platforms ? values.platforms.split(",") : PLATFORMS);
  } else {
    fail("use `release package --tag vX.Y.Z [--out dir]` or `release collect <folder> --tag vX.Y.Z [--platforms a,b]`.");
  }
}
