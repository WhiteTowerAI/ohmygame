// `node scripts/setup.ts --package <folder> [--out dir] [--version x.y.z]`: builds the Windows NSIS installer
// (`OhMyGame-<version>-win-x64-setup.exe` and its `.sha256`) using Tauri v2's built-in NSIS bundler
// (`apps/desktop/nsis/hooks.nsh` + `apps/desktop/icons/setup.ico`) and a `bun run package --desktop` folder.
//
// When OMG_WIN_SIGN_CMD is set (e.g. `signtool sign /fd sha256 ... %1`), Tauri signs the main binary,
// the embedded `uninstall.exe` (`!uninstfinalize`), and the final installer `.exe` with Authenticode.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const repo = path.resolve(import.meta.dirname, "..");
const desktopDir = path.join(repo, "apps", "desktop");
const TAURI_CLI_SPEC = "@tauri-apps/cli@2.13.0";

export const setupName = (version: string) => `OhMyGame-${version}-win-x64-setup.exe`;

export function tauriBundleConfig(options: { packageDir: string; version: string; signCmd?: string }): Record<string, unknown> {
  const pkg = path.resolve(options.packageDir);
  return {
    version: options.version,
    bundle: {
      active: true,
      targets: ["nsis"],
      publisher: "OhMyGame",
      homepage: "https://ohmygame.ai",
      resources: {
        [path.join(pkg, "bin", "omg.exe")]: "bin/omg.exe",
        [path.join(pkg, "lib", "omg")]: "lib/omg",
      },
      windows: {
        ...(options.signCmd ? { signCommand: options.signCmd } : {}),
        nsis: {
          installMode: "currentUser",
          languages: ["English", "SimpChinese"],
          installerIcon: "icons/setup.ico",
          installerHooks: "nsis/hooks.nsh",
        },
      },
    },
  };
}

export function buildSetup(options: { packageDir: string; outDir: string; version?: string }): { installer: string; sha256File: string; version: string } {
  const pkg = realpathSync(path.resolve(options.packageDir));
  if (!existsSync(path.join(pkg, "bin", "omg.exe"))) throw new Error(`${pkg} has no bin\\omg.exe.`);
  const desktopBin = path.join(desktopDir, "target", "release", "ohmygame-desktop.exe");
  if (!existsSync(desktopBin)) throw new Error(`Missing ${desktopBin}. Run \`bun run package --desktop\` or \`cargo build --release\` in apps/desktop first.`);
  const version = (options.version ?? readFileSync(path.join(pkg, "lib", "omg", "VERSION"), "utf8")).trim();
  if (!version) throw new Error(`Could not determine version from ${pkg}.`);
  const out = path.resolve(options.outDir);
  mkdirSync(out, { recursive: true });

  const signCmd = process.env.OMG_WIN_SIGN_CMD?.trim() || undefined;
  const work = mkdtempSync(path.join(os.tmpdir(), "omg-tauri-nsis-"));
  const configPath = path.join(work, "tauri.nsis.conf.json");
  writeFileSync(configPath, JSON.stringify(tauriBundleConfig({ packageDir: pkg, version, signCmd }), null, 2));

  const nsisOut = path.join(desktopDir, "target", "release", "bundle", "nsis");
  rmSync(nsisOut, { recursive: true, force: true });

  try {
    const args = ["x", TAURI_CLI_SPEC, "bundle", "--bundles", "nsis", "--ci", "--no-binary-patching", ...(signCmd ? [] : ["--no-sign"]), "--config", configPath];
    const result = spawnSync("bun", args, { cwd: desktopDir, stdio: "inherit" });
    if (result.status !== 0) throw new Error(`tauri bundle failed (${result.status ?? result.signal ?? "unknown"})`);

    const built = existsSync(nsisOut) ? readdirSync(nsisOut).find((file) => file.endsWith("-setup.exe")) : undefined;
    if (!built) throw new Error(`Tauri NSIS bundler did not produce a *-setup.exe in ${nsisOut}.`);

    const installer = path.join(out, setupName(version));
    copyFileSync(path.join(nsisOut, built), installer);
    const hash = createHash("sha256").update(readFileSync(installer)).digest("hex");
    const sha256File = `${installer}.sha256`;
    writeFileSync(sha256File, `${hash}  ${path.basename(installer)}\n`);
    return { installer, sha256File, version };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { package: { type: "string" }, out: { type: "string" }, version: { type: "string" } } });
  if (!values.package) {
    process.stderr.write("usage: node scripts/setup.ts --package <omg-win32-x64 folder> [--out dir] [--version x.y.z]\n");
    process.exit(2);
  }
  const { installer } = buildSetup({ packageDir: values.package, outDir: values.out ?? path.join(repo, "dist"), version: values.version });
  const mb = (statSync(installer).size / 1024 / 1024).toFixed(1);
  process.stdout.write(`Built ${installer} (${mb} MB)\n`);
}
