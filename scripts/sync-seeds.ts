// Maintainer tool: synchronizes `plugins/seeds.lock.json` and immutable signed archives under `plugins/seeds/`
// from OhMyGame's signed v3 plugin index so packaged builds stay 100% reproducible and offline-verifiable.
//
// Usage:
//   bun run seeds:sync [--index <url>] [--ids <ohmygame/a,ohmygame/b>] [--out <plugins-dir>] [--version <app-version>]
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { downloadPlugin, indexUrl, readIndex } from "../packages/engine/src/plugins/market.ts";
import { type LockedSeed, providerMediaKinds, SEEDS_LOCK, type SeedsLockFile, verifyLockedSeedArchive } from "../packages/engine/src/plugins/seeds.ts";
import { SEEDED_PROVIDER_PLUGINS } from "../packages/engine/src/providers/specs.ts";

const DEFAULT_AGENT_SEEDS = ["antigravity-cli", "opencode"] as const;

const { values } = parseArgs({
  options: {
    index: { type: "string" },
    ids: { type: "string" },
    out: { type: "string" },
    version: { type: "string" },
    download: { type: "string" },
  },
});

const repo = path.resolve(import.meta.dirname, "..");
const outDir = path.resolve(values.out ?? path.join(repo, "plugins"));
const seedsDir = path.join(outDir, "seeds");
const appVersion = values.version?.trim() || ENGINE_VERSION;
const url = indexUrl(values.index);
if (!url) {
  process.stderr.write("Plugin index URL is off; pass --index https://...\n");
  process.exit(1);
}

const defaultIds = [...new Set([...SEEDED_PROVIDER_PLUGINS, ...DEFAULT_AGENT_SEEDS])].sort().map((name) => `ohmygame/${name}`);
const wantedIds = values.ids
  ? values.ids
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
  : defaultIds;

const workHome = mkdtempSync(path.join(os.tmpdir(), "omg-seeds-sync-"));
try {
  const { index } = await readIndex(workHome, url, appVersion, true);
  mkdirSync(seedsDir, { recursive: true });
  const locked: LockedSeed[] = [];
  const keepFiles = new Set<string>();

  for (const id of wantedIds) {
    const match = index.plugins.find((plugin) => plugin.id.toLowerCase() === id.toLowerCase());
    if (!match) throw new Error(`Plugin ${id} not found (or incompatible with ${appVersion}) in ${url}`);
    const fileName = `${match.release.sha256}.tar.gz`;
    const dest = path.join(seedsDir, fileName);
    if (!existsSync(dest)) {
      const bytes = await downloadPlugin(match, values.download);
      writeFileSync(dest, bytes);
    }
    const providerKinds = providerMediaKinds(match.name);
    const seed: LockedSeed = {
      id: match.id,
      name: match.name,
      version: match.version,
      ...(providerKinds?.length ? { provides: providerKinds } : {}),
      url: match.release.url,
      ...(match.github ? { github: match.github } : {}),
      size: match.release.size,
      sha256: match.release.sha256,
      key: match.release.key,
      signature: match.release.signature,
      ...(match.minAppVersion ? { minAppVersion: match.minAppVersion } : {}),
    };
    verifyLockedSeedArchive(seed, readFileSync(dest), appVersion);
    locked.push(seed);
    keepFiles.add(fileName);
    process.stdout.write(`  ok  ${seed.id}@${seed.version} (${seed.sha256.slice(0, 12)})\n`);
  }

  // Atomically commit the new lockfile FIRST so an interrupted write can never leave the previous lockfile missing archives.
  const lockFile: SeedsLockFile = { version: 1, seeds: locked };
  const lockPath = path.join(outDir, SEEDS_LOCK);
  const tmpLock = path.join(outDir, `.${SEEDS_LOCK}.${process.pid}.tmp`);
  writeFileSync(tmpLock, `${JSON.stringify(lockFile, null, 2)}\n`);
  renameSync(tmpLock, lockPath);

  for (const file of readdirSync(seedsDir)) {
    if (file.endsWith(".tar.gz") && !keepFiles.has(file)) {
      rmSync(path.join(seedsDir, file), { force: true });
    }
  }
  process.stdout.write(`Wrote ${lockPath} with ${locked.length} verified seeds.\n`);
} finally {
  rmSync(workHome, { recursive: true, force: true });
}
