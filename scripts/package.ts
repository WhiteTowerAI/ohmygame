// `bun run package [--out dir] [--desktop] [--no-smoke] [--version x.y.z]`: OhMyGame as a self-contained Mac app,
// DMG, and update archive on macOS, or one folder and a .tar.gz elsewhere (with its SHA-256 and version, for install.sh,
// install.ps1 and `omg update`), for this platform. --desktop adds the desktop shell on Windows.
//
//   omg-<os>-<arch>/
//     bin/omg                    the CLI; finds everything below from its real location
//     lib/omg/node               the Node that runs the engine (this one, or OMG_PACKAGE_NODE)
//     lib/omg/engine/main.mjs    the engine, bundled by Bun
//     lib/omg/engine/defaults.json  settings' defaults, from OMG_DEFAULT_AUTH_URL, _AUTH_KEY, _CLOUD_URL
//     lib/omg/engine/templates/  what `omg new` copies, with the libraries each template lists already in it
//     lib/omg/engine/examples/   the example games' catalog and covers (their files are downloaded when used)
//     lib/omg/engine/plugins/    the plugins that come with OhMyGame, installed by name (`omg plugin add fal`);
//                                not those plugins/market.json names, which the plugin index has
//     lib/omg/engine/web/        the web UI
//     lib/omg/engine/node_modules/playwright-core/  as files: bundled, it reads its own files from the build machine
//     lib/omg/engine/node_modules/@ohmygame/game-sdk/  the game SDK's browser clients, rules modules and guide, for
//                                                      `omg sdk setup` and `omg multiplayer`
//     lib/omg/engine/node_modules/@earendil-works/pi-coding-agent/  Pi, the agent that comes with Next: its bundled
//                                                      command line and what it reads beside it (not its docs)
//     lib/omg/engine/node_modules/@silvia-odwyer/photon-node/  what Pi makes large pictures smaller with
//     lib/omg/engine/node_modules/jiti/  what Pi loads extensions with (OhMyGame's confirmations are one)
//     lib/omg/engine/skills/ohmygame/  OhMyGame's Skill, which the engine gives Pi
//     bin/omg-desktop       with --desktop on Windows; on macOS, OhMyGame.app bundles omg, node and engine inside itself
//
// On macOS, OMG_CODESIGN_IDENTITY (and OMG_NOTARY_PROFILE) sign and notarize it: scripts/sign.ts.
//
// Then it tries the package in a temp home with no Node on the PATH,
// through a symlink to bin/omg as the installer makes, and deletes the temp folder.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createTarGz, tarFailure } from "../packages/engine/src/core/process.ts";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { unpack } from "../packages/engine/src/plugins/archive.ts";
import { MANIFEST, readManifestSync, tooNew } from "../packages/engine/src/plugins/manifest.ts";
import { excludedFromBundle, MARKET_LIST, providerMediaKinds, readSeedsLock, SEEDS_LOCK, SEEDS_MANIFEST, type SeedRuntimeManifest, verifyLockedSeedArchive } from "../packages/engine/src/plugins/seeds.ts";
import { verifyMinisignFile } from "../packages/engine/src/update/minisign.ts";
import { writeRepoReleaseNotes } from "./release-notes.ts";
import { macBundleVersion, signMac } from "./sign.ts";

/**
 * Populates `<engine>/plugins` and writes its runtime `seeds.json` whitelist. When `plugins/seeds.lock.json` is
 * present, every locked archive in `plugins/seeds/<sha256>.tar.gz` is cryptographically verified against the target
 * release version and safely unpacked; otherwise pre-cutover source plugins (excluding `market.json` entries outside
 * seeded providers) are copied and recorded into `seeds.json`.
 */
export async function stageBundledPlugins(repoPluginsDir: string, targetPluginsDir: string, targetVersion: string): Promise<SeedRuntimeManifest> {
  mkdirSync(targetPluginsDir, { recursive: true });
  const lock = readSeedsLock(repoPluginsDir);
  if (lock) {
    const seeds: SeedRuntimeManifest["seeds"] = [];
    for (const seed of lock.seeds) {
      const archive = path.join(repoPluginsDir, "seeds", `${seed.sha256}.tar.gz`);
      const archiveBytes = readFileSync(archive);
      verifyLockedSeedArchive(seed, archiveBytes, targetVersion);
      const staging = mkdtempSync(path.join(os.tmpdir(), "omg-seed-unpack-"));
      try {
        const unpacked = await unpack(archiveBytes, staging, seed.id);
        const manifest = readManifestSync(unpacked);
        if (manifest.name !== seed.name || manifest.version !== seed.version) {
          throw new Error(`Locked seed ${seed.id} unpacked as ${manifest.name}@${manifest.version}, expected ${seed.name}@${seed.version}`);
        }
        const incompatible = tooNew(manifest, targetVersion);
        if (incompatible) throw new Error(`Locked seed ${seed.id}@${seed.version} is incompatible with ${targetVersion}: ${incompatible}`);
        cpSync(unpacked, path.join(targetPluginsDir, seed.name), { recursive: true, filter: noSourceMaps });
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
      seeds.push({
        id: seed.id,
        name: seed.name,
        version: seed.version,
        archiveSha256: seed.sha256,
        ...(seed.provides?.length ? { provides: seed.provides } : {}),
      });
    }
    const runtime: SeedRuntimeManifest = { version: 1, seeds };
    writeFileSync(path.join(targetPluginsDir, SEEDS_MANIFEST), `${JSON.stringify(runtime, null, 2)}\n`);
    return runtime;
  }

  const excluded = excludedFromBundle(repoPluginsDir);
  cpSync(repoPluginsDir, targetPluginsDir, {
    recursive: true,
    filter: (from) => {
      if (!noSourceMaps(from)) return false;
      const rel = path.relative(repoPluginsDir, from);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      const top = parts[0]!;
      return (
        top !== MARKET_LIST &&
        top !== SEEDS_LOCK &&
        top !== SEEDS_MANIFEST &&
        top !== "seeds" &&
        !excluded.has(top) &&
        !top.startsWith(".") &&
        parts.at(-1) !== ".DS_Store"
      );
    },
  });
  const seeds: SeedRuntimeManifest["seeds"] = [];
  for (const entry of readdirSync(targetPluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const folder = path.join(targetPluginsDir, entry.name);
    if (!existsSync(path.join(folder, MANIFEST))) continue;
    const manifest = readManifestSync(folder);
    const incompatible = tooNew(manifest, targetVersion);
    if (incompatible) throw new Error(`Bundled plugin ${manifest.name}@${manifest.version} is incompatible with ${targetVersion}: ${incompatible}`);
    const providerKinds = providerMediaKinds(manifest.name);
    seeds.push({
      id: `ohmygame/${manifest.name}`,
      name: manifest.name,
      version: manifest.version,
      ...(providerKinds?.length ? { provides: providerKinds } : {}),
    });
  }
  const runtime: SeedRuntimeManifest = { version: 1, seeds };
  writeFileSync(path.join(targetPluginsDir, SEEDS_MANIFEST), `${JSON.stringify(runtime, null, 2)}\n`);
  return runtime;
}

/** Excludes sourcemaps (`.js.map`, `.d.ts.map`, …) from packaged directories. */
export const noSourceMaps = (from: string): boolean => !from.endsWith(".map");

/** Rust static musl target for packaged Linux CLI binaries so they do not depend on the build runner's glibc. */
export function linuxMuslTarget(platform: NodeJS.Platform, arch: string): string | undefined {
  if (platform !== "linux") return undefined;
  if (arch === "x64") return "x86_64-unknown-linux-musl";
  if (arch === "arm64") return "aarch64-unknown-linux-musl";
  return undefined;
}

/** Checks via `rustup` (when available) that `target` is installed before compiling a musl Linux CLI binary. */
export function ensureRustTarget(target: string, probe: () => { status: number | null; stdout?: string } = () => spawnSync("rustup", ["target", "list", "--installed"], { encoding: "utf8" })): void {
  const result = probe();
  if (result.status !== 0) return;
  const installed = new Set((result.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  if (!installed.has(target)) {
    throw new Error(`Rust target ${target} is not installed. Run \`rustup target add ${target}\` and retry.`);
  }
}

/** Verifies that a packaged Linux ELF64 binary has no `PT_INTERP` dynamic linker (i.e. is statically linked). */
export function assertStaticElf(file: string): void {
  const bytes = readFileSync(file);
  if (bytes.length < 64 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    throw new Error(`${file} is not an ELF binary.`);
  }
  if (bytes[4] !== 2 || bytes[5] !== 1) {
    throw new Error(`${file} is not a 64-bit little-endian ELF binary.`);
  }
  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  const phnum = bytes.readUInt16LE(56);
  for (let i = 0; i < phnum; i++) {
    const offset = phoff + i * phentsize;
    if (offset + 4 > bytes.length) break;
    // PT_INTERP (3) names the runtime dynamic loader (e.g. ld-linux.so / glibc).
    if (bytes.readUInt32LE(offset) === 3) {
      throw new Error(`${file} is dynamically linked (has PT_INTERP); Linux release packages must link statically with musl.`);
    }
  }
}

/** Fails if any `.map` file slipped into a packaged directory. */
export function assertNoSourceMaps(dir: string): void {
  const found = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".map"))
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
  if (found.length) {
    throw new Error(`Packaged directory ${dir} must not contain sourcemaps:\n${found.map((file) => `  ${file}`).join("\n")}`);
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" }, desktop: { type: "boolean" }, "no-smoke": { type: "boolean" }, version: { type: "string" } } });
  // What `omg update` compares: this package's version, in lib/omg/VERSION and beside the archive.
  const version = values.version ?? ENGINE_VERSION;
  const repo = path.resolve(import.meta.dirname, "..");
  mkdirSync(path.resolve(values.out ?? path.join(repo, "dist")), { recursive: true });
  // Real paths: on macOS the temp folder is behind a symlink, and the CLI resolves its own.
  const out = realpathSync(path.resolve(values.out ?? path.join(repo, "dist")));
  const mac = process.platform === "darwin";
  const macPubkey = process.env.OMG_MAC_UPDATE_PUBKEY?.trim() || undefined;
  const hasMacPrivkey = Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH);
  if (mac && Boolean(macPubkey) !== hasMacPrivkey) {
    throw new Error("OMG_MAC_UPDATE_PUBKEY and TAURI_SIGNING_PRIVATE_KEY(_PATH) must be set together.");
  }
  const name = `omg-${process.platform}-${process.arch}`;
  const root = path.join(out, name);
  const engine = path.join(root, "lib/omg/engine");
  const exe = process.platform === "win32" ? ".exe" : "";

  function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
    const result = spawnSync(command, args, { cwd: options.cwd ?? repo, env: options.env ?? process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(`${path.basename(command)} ${args.join(" ")} failed (${result.status ?? result.signal}):\n${result.stdout}${result.stderr}`);
    return result.stdout;
  }
  const step = (message: string) => process.stderr.write(`${message}\n`);
  const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

  const cliTarget = linuxMuslTarget(process.platform, process.arch);

  step("Building the web UI and the CLI");
  run("bun", ["run", "build:web"]);
  if (cliTarget) {
    ensureRustTarget(cliTarget);
    run("cargo", ["build", "--release", "--manifest-path", "crates/omg/Cargo.toml", "--target", cliTarget]);
  } else {
    run("bun", ["run", "build:cli"]);
  }

  rmSync(root, { recursive: true, force: true });
  mkdirSync(path.join(root, "bin"), { recursive: true });
  mkdirSync(path.join(engine, "node_modules"), { recursive: true });

  step("Bundling the engine");
  const bundle = path.join(engine, "main.mjs");
  run("bun", ["build", path.join(repo, "packages/engine/src/main.ts"), "--target=node", "--format=esm", "--external", "playwright-core", "--outfile", bundle]);
  // Bun writes this machine's folder into CommonJS modules' `__dirname`. The two that have one (msgpackr's
  // optional native addon, Colyseus) only look there for optional files, so the engine's own folder does.
  // On Windows the folder is written with `\\` or `/`.
  const repoForms = [...new Set([repo, JSON.stringify(repo).slice(1, -1), repo.split(path.sep).join("/")])];
  const dirnames = new RegExp(`__dirname = "(?:${repoForms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[^"]*node_modules[^"]*"`, "g");
  writeFileSync(bundle, readFileSync(bundle, "utf8").replace(dirnames, "__dirname = import.meta.dirname"));
  // A path only this machine has would work here and nowhere else.
  const bundled = readFileSync(bundle, "utf8");
  if (repoForms.some((form) => bundled.includes(form))) throw new Error(`The bundle refers to ${repo}; it would only run on this machine.`);

  const cliBinary = path.join(repo, "crates/omg/target", ...(cliTarget ? [cliTarget] : []), "release", `omg${exe}`);
  if (cliTarget) assertStaticElf(cliBinary);
  copyFileSync(cliBinary, path.join(root, `bin/omg${exe}`));
  const node = process.env.OMG_PACKAGE_NODE || process.execPath;
  copyFileSync(node, path.join(root, `lib/omg/node${exe}`));
  chmodSync(path.join(root, `lib/omg/node${exe}`), 0o755);
  cpSync(path.join(repo, "packages/engine/src/project/templates"), path.join(engine, "templates"), { recursive: true, filter: noSourceMaps });
  cpSync(path.join(repo, "packages/engine/src/project/examples"), path.join(engine, "examples"), { recursive: true, filter: noSourceMaps });
  await stageBundledPlugins(path.join(repo, "plugins"), path.join(engine, "plugins"), version);
  for (const template of readdirSync(path.join(engine, "templates"))) {
    const manifest = JSON.parse(readFileSync(path.join(engine, "templates", template, "template.json"), "utf8")) as { vendor?: Record<string, string> };
    for (const [target, spec] of Object.entries(manifest.vendor ?? {})) {
      mkdirSync(path.dirname(path.join(engine, "templates", template, target)), { recursive: true });
      copyFileSync(realpathSync(path.join(repo, "packages/engine/node_modules", spec)), path.join(engine, "templates", template, target));
    }
  }
  cpSync(path.join(repo, "apps/web/dist"), path.join(engine, "web"), { recursive: true, filter: noSourceMaps });
  cpSync(realpathSync(path.join(repo, "packages/engine/node_modules/playwright-core")), path.join(engine, "node_modules/playwright-core"), { recursive: true, dereference: true, filter: noSourceMaps });
  // The game SDK's browser client and guide, which `omg sdk setup` copies into games; the room client and what a game's
  // own rules import, which `omg multiplayer setup` copies and its rules checks and tests load.
  const RULES_SDK = ["define-game", "testing", "host", "rules", "multiplayer-protocol"].flatMap((name) => [`dist/${name}.js`, `dist/${name}.d.ts`]);
  for (const file of ["dist/browser/client.js", "dist/browser/multiplayer.js", ...RULES_SDK, "AGENT_GUIDE.md", "package.json"]) {
    mkdirSync(path.dirname(path.join(engine, "node_modules/@ohmygame/game-sdk", file)), { recursive: true });
    copyFileSync(realpathSync(path.join(repo, "packages/engine/node_modules/@ohmygame/game-sdk", file)), path.join(engine, "node_modules/@ohmygame/game-sdk", file));
  }

  // Pi: its command line is one bundle (Node built-ins only) that reads its package.json, README and themes from its
  // folder; it loads two libraries from outside: jiti for extensions and photon-node for pictures. Its docs and
  // examples stay out.
  const piFrom = realpathSync(path.join(repo, "packages/engine/node_modules/@earendil-works/pi-coding-agent"));
  const piTo = path.join(engine, "node_modules/@earendil-works/pi-coding-agent");
  for (const part of ["package.json", "README.md", "dist/bundle", "dist/modes/interactive/theme"]) cpSync(path.join(piFrom, part), path.join(piTo, part), { recursive: true, dereference: true, filter: noSourceMaps });
  for (const library of ["@silvia-odwyer/photon-node", "jiti"]) cpSync(realpathSync(path.join(piFrom, "../..", library)), path.join(engine, "node_modules", library), { recursive: true, dereference: true, filter: noSourceMaps });
  cpSync(path.join(repo, "skills/ohmygame"), path.join(engine, "skills/ohmygame"), { recursive: true, filter: noSourceMaps });

  // Public values (the old app's builds take them from CI variables too), kept out of the repository.
  const defaultVars: Record<string, string[]> = {
    "auth.url": ["OMG_DEFAULT_AUTH_URL"],
    "auth.key": ["OMG_DEFAULT_AUTH_KEY"],
    "cloud.url": ["OMG_DEFAULT_CLOUD_URL"],
    "games.url": ["OMG_DEFAULT_GAMES_URL"],
    "telemetry.posthogKey": ["OMG_DEFAULT_POSTHOG_KEY", "VITE_POSTHOG_KEY"],
    "telemetry.posthogHost": ["OMG_DEFAULT_POSTHOG_HOST", "VITE_POSTHOG_HOST"],
    "telemetry.sentryDsn": ["OMG_DEFAULT_SENTRY_DSN", "SENTRY_DSN"],
  };
  const defaults = Object.fromEntries(
    Object.entries(defaultVars)
      .map(([key, names]) => [key, names.map((variable) => process.env[variable]?.trim()).find(Boolean)] as const)
      .filter((entry): entry is readonly [string, string] => Boolean(entry[1])),
  );
  writeFileSync(path.join(root, "lib/omg/VERSION"), `${version}\n`);
  writeFileSync(path.join(engine, "defaults.json"), `${JSON.stringify(defaults, null, 2)}\n`);
  writeRepoReleaseNotes(path.join(engine, "release-notes.json"), version, { strict: false });
  const missing = ["auth.url", "auth.key", "cloud.url"].filter((key) => !(key in defaults));
  if (missing.length) step(`No default for ${missing.join(", ")}, so this package can't sign in, show the community or share until they are set with omg config set. Give OMG_DEFAULT_AUTH_URL, OMG_DEFAULT_AUTH_KEY and OMG_DEFAULT_CLOUD_URL to build one that can.`);
  assertNoSourceMaps(engine);

  const app = path.join(root, "OhMyGame.app");
  const macos = path.join(app, "Contents/MacOS");
  if (mac || values.desktop) desktop();
  if (mac) {
    step("Signing the Mac application");
    for (const line of signMac(app)) step(`  ${line}`);
  }
  if (!values["no-smoke"]) await smoke();

  const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

  step("Packing");
  if (mac) {
    const baseName = `OhMyGame-${version}-${process.arch}`;
    const base = path.join(out, baseName);
    const staging = mkdtempSync(path.join(out, ".dmg-"));
    try {
      run("ditto", [app, path.join(staging, "OhMyGame.app")]);
      symlinkSync("/Applications", path.join(staging, "Applications"));
      run("hdiutil", ["create", "-ov", "-format", "UDZO", "-volname", "OhMyGame", "-srcfolder", staging, `${base}.dmg`]);
      for (const line of signMac(`${base}.dmg`)) step(`  ${line}`);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }

    const archiveName = `${baseName}.app.tar.gz`;
    const archive = path.join(out, archiveName);
    const packed = createTarGz(root, archive, ["OhMyGame.app"]);
    if (packed.status !== 0) throw new Error(`tar failed: ${tarFailure(packed)}`);
    const archiveSha = sha256(archive);
    writeFileSync(`${archive}.sha256`, `${archiveSha}  ${archiveName}\n`);
    writeFileSync(path.join(out, `${name}.version`), `${version}\n`);

    let signature: string | undefined;
    if (hasMacPrivkey) {
      const tauriCli = path.join(repo, "node_modules/@tauri-apps/cli/tauri.js");
      if (!existsSync(tauriCli)) throw new Error("Missing @tauri-apps/cli in node_modules; run `bun install` first.");
      run(process.execPath, [tauriCli, "signer", "sign", "--app-version", version, archive]);
      signature = readFileSync(`${archive}.sig`, "utf8").trim() || undefined;
      if (!signature) throw new Error(`${archive}.sig is empty.`);
      await verifyMinisignFile(archive, signature, macPubkey!, version);
    }
    // Local manifest so OMG_DOWNLOAD_URL=dist works directly for `omg update` trials.
    const platformKey = process.arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64";
    writeFileSync(
      path.join(out, "macos-update.json"),
      `${JSON.stringify({ version, platforms: { [platformKey]: { file: archiveName, sha256: archiveSha, ...(signature ? { signature } : {}) } } }, null, 2)}\n`,
    );
    process.stdout.write(`${app}\n${base}.dmg  ${mb(statSync(`${base}.dmg`).size)}\n${archive}  ${mb(statSync(archive).size)}\n`);
  } else {
    const archive = path.join(out, `${name}.tar.gz`);
    const packed = createTarGz(out, archive, [name]);
    if (packed.status !== 0) throw new Error(`tar failed: ${tarFailure(packed)}`);
    // install.sh checks the download against this.
    writeFileSync(`${archive}.sha256`, `${sha256(archive)}  ${name}.tar.gz\n`);
    writeFileSync(path.join(out, `${name}.version`), `${version}\n`);
    const sizeOf = (file: string): number => (statSync(file).isDirectory() ? readdirSync(file).reduce((sum, entry) => sum + sizeOf(path.join(file, entry)), 0) : statSync(file).size);
    process.stdout.write(`${root}  ${mb(sizeOf(root))}\n${archive}  ${mb(statSync(archive).size)}\n`);
  }

  /** Build the desktop shell and assemble the self-contained macOS app (or Windows exe). */
  function desktop() {
    step("Building the desktop shell");
    const crate = path.join(repo, "apps/desktop");
    const env = mac ? { ...process.env, TAURI_CONFIG: JSON.stringify({ version }) } : process.env;
    run("cargo", ["build", "-q", "--locked", "--release"], { cwd: crate, env });
    const binary = path.join(crate, `target/release/ohmygame-desktop${exe}`);
    if (process.platform !== "darwin") {
      copyFileSync(binary, path.join(root, `bin/omg-desktop${exe}`));
      chmodSync(path.join(root, `bin/omg-desktop${exe}`), 0o755);
      return;
    }
    mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
    mkdirSync(path.join(app, "Contents/Resources"));
    copyFileSync(binary, path.join(app, "Contents/MacOS/ohmygame-desktop"));
    renameSync(path.join(root, "bin/omg"), path.join(macos, "omg"));
    // Node stays in Resources/omg: an executable in Contents/MacOS counts as the app, so a Node that sets its process
    // title (npm, Pi) shows in the Dock, and agents, whose PATH starts with omg's folder, would run it as their `node`.
    renameSync(path.join(root, "lib/omg"), path.join(app, "Contents/Resources/omg"));
    if (macPubkey) {
      writeFileSync(path.join(app, "Contents/Resources/omg/update-pubkey"), `${macPubkey}\n`);
    }
    const { shortVersion, bundleVersion } = macBundleVersion(version);
    const plist = {
      CFBundleExecutable: "ohmygame-desktop",
      CFBundleIdentifier: "ai.ohmygame.desktop",
      CFBundleName: "OhMyGame",
      CFBundleDisplayName: "OhMyGame",
      CFBundleIconFile: "icon",
      CFBundlePackageType: "APPL",
      CFBundleShortVersionString: shortVersion,
      CFBundleVersion: bundleVersion,
      LSMinimumSystemVersion: "11.0",
      NSCameraUsageDescription: "Allow games you approve to use your camera.",
      NSMicrophoneUsageDescription: "Allow games you approve to use your microphone.",
    };
    const entries = Object.entries(plist).map(([key, value]) => `  <key>${key}</key><string>${value}</string>`);
    writeFileSync(
      path.join(app, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries.join("\n")}
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
`,
    );
    const iconset = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-iconset-")));
    const set = path.join(iconset, "icon.iconset");
    mkdirSync(set);
    try {
      for (const size of [16, 32, 128, 256, 512])
        for (const scale of [1, 2]) {
          const pixels = size * scale;
          if (pixels > 512) continue;
          run("sips", ["-z", String(pixels), String(pixels), path.join(crate, "icons/icon.png"), "--out", path.join(set, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`)]);
        }
      run("iconutil", ["-c", "icns", set, "-o", path.join(app, "Contents/Resources/icon.icns")]);
    } finally {
      rmSync(iconset, { recursive: true, force: true });
    }
  }

  /** Uses the package as someone who just installed it would, without Node on the PATH. */
  async function smoke() {
    step("Trying the package");
    // A fake model for Pi, in a process of its own: the checks below wait on the package synchronously.
    const model = spawn(process.execPath, ["--input-type=module", "-e", `const { fakeModel } = await import(${JSON.stringify(pathToFileURL(path.join(repo, "test/fakes.ts")).href)}); console.log((await fakeModel()).url);`], { stdio: ["ignore", "pipe", "inherit"] });
    const modelUrl = await new Promise<string>((resolve, reject) => {
      model.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString().trim()));
      model.once("exit", (code) => reject(new Error(`The fake model quit (${code})`)));
    });
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-package-")));
    const home = path.join(temp, "home");
    mkdirSync(path.join(temp, "bin"));
    mkdirSync(path.join(temp, "games"));
    mkdirSync(home);
    const windows = process.platform === "win32";
    // As install.sh makes it, through a symlink; install.ps1 puts bin itself on the PATH.
    const omgPath = windows ? path.join(root, "bin/omg.exe") : path.join(temp, "bin/omg");
    if (!windows) symlinkSync(mac ? path.join(macos, "omg") : path.join(root, "bin/omg"), omgPath);
    const packagedNode = mac ? path.join(app, "Contents/Resources/omg/node") : path.join(root, `lib/omg/node${exe}`);
    const packagedEngine = mac ? path.join(app, "Contents/Resources/omg/engine") : engine;
    const system = process.env.SystemRoot ?? "C:\\Windows";
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: windows ? `${system}\\System32;${system}` : "/usr/bin:/bin",
      TMPDIR: os.tmpdir(),
      // What Windows programs expect to find; Playwright's browsers are under LOCALAPPDATA.
      ...(windows ? { SystemRoot: system, TEMP: os.tmpdir(), TMP: os.tmpdir(), USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
      // Keep OMG_HOME distinct from `$HOME/.ohmygame` so `own_home()` assigns an isolated desktop instance ID
      // and local packaging never collides with an already-running OhMyGame.app on the developer's machine.
      OMG_HOME: path.join(temp, "omg-home"),
      OMG_KEYCHAIN: "file",
      OMG_LAN_ADDRESS: "127.0.0.1",
      OMG_NO_BROWSER: "1",
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
      OMG_NO_UPDATE_CHECK: "1",
      OMG_NO_TELEMETRY: "1",
      FAKE_MODEL_KEY: "smoke-key",
    };
    const omg = (args: string[], cwd = path.join(temp, "games")) => run(omgPath, args, { cwd, env });
    // The desktop shell's browser data: WebKit's on macOS, WebView2's on Windows.
    const webkitData = windows ? (process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "ai.ohmygame.desktop")] : []) : ["Caches", "WebKit"].map((folder) => path.join(os.homedir(), "Library", folder, "ai.ohmygame.desktop"));
    const existed = new Set(webkitData.filter((folder) => existsSync(folder)));
    try {
      const status = JSON.parse(omg(["status", "--json"])) as { result: { data: { pid: number } } };
      const pid = String(status.result.data.pid);
      const runtime = windows ? run("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).Path`]) : run("ps", ["-o", "command=", "-p", pid]);
      // Windows may name the same folder by its short (8.3) name.
      const ours = windows ? runtime.trim().toLowerCase().endsWith(path.join("lib", "omg", "node.exe")) : runtime.startsWith(packagedNode);
      if (!ours) throw new Error(`The engine runs on something else: ${runtime}`);
      const releaseNotes = JSON.parse(omg(["release", "notes", "--json"])) as { result: { data: { currentVersion: string; installed: boolean; releases: unknown[] } } };
      if (releaseNotes.result.data.currentVersion !== version || !releaseNotes.result.data.installed) {
        throw new Error(`omg release notes reported unexpected version: ${JSON.stringify(releaseNotes.result.data)}`);
      }
      const settings = omg(["config", "list"]);
      for (const key of Object.keys(defaults)) if (!settings.includes(`${key} = ${defaults[key]}  (default)`)) throw new Error(`${key}'s default is missing:\n${settings}`);
      omg(["new", "smoke"]);
      if (!existsSync(path.join(temp, "games/smoke/index.html"))) throw new Error("omg new made no game");
      const played = spawnSync(omgPath, ["play", "--settle", "300"], { cwd: path.join(temp, "games/smoke"), env, encoding: "utf8" });
      if (played.stdout.startsWith("Played")) step("  omg play: ok");
      else if (/No Chromium-based browser/.test(played.stderr + played.stdout)) step("  omg play: no browser on this machine, skipped");
      else throw new Error(`omg play failed:\n${played.stdout}${played.stderr}`);
      const endpoint = JSON.parse(readFileSync(path.join(env.OMG_HOME!, "run/endpoint.json"), "utf8")) as { url: string };
      const page = run("curl", ["-s", `${endpoint.url}/`]);
      if (!/<script[^>]+type="module"/.test(page)) throw new Error(`The web UI is missing: ${page.slice(0, 120)}`);
      step("  status, config, new, web UI: ok");
      // Pi, run by the package's Node, chats with a fake model, changes a file and finds photon-node.
      const pi = path.join(env.OMG_HOME!, "pi");
      mkdirSync(pi, { recursive: true });
      writeFileSync(path.join(pi, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: modelUrl, api: "openai-completions", apiKey: "$FAKE_MODEL_KEY", models: [{ id: "fake-1", name: "Fake One" }] } } }));
      const agents = omg(["chat", "agents"]);
      if (!/^pi +OhMyGame +\d+\.\d+\.\d+/m.test(agents)) throw new Error(`Pi isn't there:\n${agents}`);
      const said = omg(["chat", "send", "--agent", "pi", "edit the notes"], path.join(temp, "games/smoke"));
      if (!said.includes("Wrote it.") || !existsSync(path.join(temp, "games/smoke/notes.txt"))) throw new Error(`Pi didn't edit the notes:\n${said}`);
      const commands = omg(["chat", "commands", "--agent", "pi"], path.join(temp, "games/smoke"));
      if (!commands.includes("/skill:ohmygame")) throw new Error(`Pi hasn't OhMyGame's Skill:\n${commands}`);
      const chunks = path.join(packagedEngine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/x.js");
      run(packagedNode, ["--input-type=module", "-e", `import { createRequire } from "node:module"; import { pathToFileURL } from "node:url"; await import(pathToFileURL(createRequire(${JSON.stringify(chunks)}).resolve("@silvia-odwyer/photon-node")).href);`]);
      step("  Pi: ok");
      const desktopShell = existsSync(app) ? path.join(app, "Contents/MacOS/ohmygame-desktop") : path.join(root, `bin/omg-desktop${exe}`);
      if (existsSync(desktopShell)) {
        // Found from inside the package, with nothing on the PATH; WebKit's data for it is removed below.
        const shell = spawnSync(desktopShell, [], { env: { ...env, OMG_DESKTOP_SMOKE: "1" }, encoding: "utf8", timeout: 60_000 });
        const page = shell.stdout.split("\n").find((line) => line.startsWith("loaded "));
        if (!page || !page.includes(`${endpoint.url}/login`)) throw new Error(`The desktop shell didn't open the web UI:\n${shell.stdout}${shell.stderr}`);
        // WebView2's own fallback when the shell names no data folder: inside the install, gone with each update.
        const beside = `${desktopShell}.WebView2`;
        if (existsSync(beside)) throw new Error(`The desktop shell kept its browser data in the package: ${beside}`);
        step("  desktop shell: ok");
      }
    } finally {
      model.kill();
      spawnSync(omgPath, ["stop", "--no-start"], { env });
      for (let tries = 0; tries < 100 && existsSync(path.join(env.OMG_HOME!, "run/endpoint.json")); tries++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      rmSync(temp, { recursive: true, force: true, maxRetries: windows ? 10 : 0 });
      for (const folder of webkitData) if (!existed.has(folder)) rmSync(folder, { recursive: true, force: true, maxRetries: 10 });
    }
  }
}

if (import.meta.main) await main();
