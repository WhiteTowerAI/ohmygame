// Engine-owned single source of truth for plugin metadata, compatibility (`minAppVersion`), offline seeds, and
// declared ACP agents. Every engine subsystem (chat, skills, project templates/web, providers, pages) reads from
// this read-only snapshot instead of scanning `plugins.json` and `omg-plugin.json` independently on disk.
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { isOfficialSource } from "../providers/specs.ts";
import { readText } from "../core/stored.ts";
import { type AgentSpec, type Manifest, MANIFEST, type MediaKind, readManifestSync, tooNew } from "./manifest.ts";
import { bundledFolder, bundledPluginsSync, type BundledSeed, providerMediaKinds, SEEDS_MANIFEST } from "./seeds.ts";
import { type Installed, parsePluginState, type PluginState } from "./store.ts";

/** Preferred ordering for built-in recommended ACP agents (after Pi, Claude Code, and Codex). */
export const RECOMMENDED_AGENTS = ["antigravity", "opencode"] as const;

export interface SeedRecord {
  readonly name: string;
  readonly folder: string;
  readonly manifest: Manifest;
  readonly compatible: boolean;
  readonly incompatibilityReason?: string;
  readonly provides?: readonly MediaKind[];
  readonly archiveSha256?: string;
}

export interface InstalledRecord {
  readonly name: string;
  readonly folder: string;
  readonly installed: Installed;
  readonly manifest?: Manifest;
  readonly seeded: boolean;
  readonly official: boolean;
  readonly enabled: boolean;
  readonly compatible: boolean;
  readonly incompatibilityReason?: string;
  readonly provides: readonly MediaKind[];
}

export interface ActivePluginRecord {
  readonly name: string;
  readonly folder: string;
  readonly manifest: Manifest;
  readonly seeded: boolean;
  readonly materialized: boolean;
  readonly official: boolean;
  readonly provides: readonly MediaKind[];
}

export interface DeclaredPluginAgent {
  readonly spec: AgentSpec;
  readonly plugin: string;
  readonly folder: string;
  readonly iconFile?: string;
  readonly materialized: boolean;
}

export interface PluginSnapshot {
  readonly revision: number;
  readonly release?: string;
  /** Global installed plugins from `plugins.json` (excluding Studio-only dev links). */
  readonly installed: ReadonlyMap<string, InstalledRecord>;
  /** Studio-only dev-linked plugin slugs present in `plugins.json`. */
  readonly studioPlugins: ReadonlySet<string>;
  /** Enabled, non-studio, version-compatible materialized plugins. */
  readonly active: readonly ActivePluginRecord[];
  /** Shipped offline seed plugins available to this build. */
  readonly seeds: ReadonlyMap<string, SeedRecord>;
  /** Enabled, compatible materialized plugins PLUS non-shadowed compatible agent seeds. */
  readonly activeWithAgentSeeds: readonly ActivePluginRecord[];
  /** Deterministic ACP agents declared by `activeWithAgentSeeds`. */
  readonly agents: readonly DeclaredPluginAgent[];
  /** All installed (including disabled/studio) and seeded plugin slugs known in this home. */
  readonly knownNames: ReadonlySet<string>;
}

function fileStamp(file: string): string {
  try {
    const info = statSync(file);
    return `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
  } catch {
    return "";
  }
}

function readStateRaw(stateFile: string): PluginState {
  return parsePluginState(readText(stateFile)).value;
}

function seedRecordOf(seed: BundledSeed, release: string | undefined): SeedRecord {
  const incompatibilityReason = tooNew(seed.manifest, release);
  return {
    name: seed.manifest.name,
    folder: seed.folder,
    manifest: seed.manifest,
    compatible: !incompatibilityReason,
    ...(incompatibilityReason ? { incompatibilityReason } : {}),
    ...(seed.provides?.length ? { provides: seed.provides } : {}),
    ...(seed.archiveSha256 ? { archiveSha256: seed.archiveSha256 } : {}),
  };
}

function fallbackProvides(name: string, installed: Installed, seed: SeedRecord | undefined): readonly MediaKind[] {
  if (installed.provides?.length) return installed.provides;
  if (seed?.provides?.length && isOfficialSource(name, installed.source)) return seed.provides;
  if (isOfficialSource(name, installed.source)) return providerMediaKinds(name) ?? [];
  return [];
}

/** Pure, stateless snapshot reader for standalone utilities and unit tests outside a running engine. */
export function readPluginSnapshot(home: string, release?: string, revision = 1): PluginSnapshot {
  const pluginsDir = path.join(home, "plugins");
  const state = readStateRaw(path.join(home, "plugins.json"));
  const seeds = new Map<string, SeedRecord>();
  for (const seed of bundledPluginsSync(release)) {
    const record = seedRecordOf(seed, release);
    seeds.set(record.name, record);
  }

  const installed = new Map<string, InstalledRecord>();
  const studioPlugins = new Set<string>();
  const active: ActivePluginRecord[] = [];
  const knownNames = new Set<string>(seeds.keys());

  for (const [name, record] of Object.entries(state.plugins).sort(([a], [b]) => a.localeCompare(b))) {
    knownNames.add(name);
    if (record.studio) {
      studioPlugins.add(name);
      continue;
    }
    const folder = record.dev ? record.source : path.join(pluginsDir, name);
    const seed = seeds.get(name);
    let manifest: Manifest | undefined;
    if (existsSync(path.join(folder, MANIFEST))) {
      try {
        manifest = readManifestSync(folder);
      } catch {
        manifest = undefined;
      }
    }
    const incompatibilityReason = manifest ? tooNew(manifest, release) : undefined;
    const compatible = !incompatibilityReason;
    const enabled = !record.disabled;
    const official = isOfficialSource(name, record.source);
    const provides = fallbackProvides(name, record, seed);
    const installedRecord: InstalledRecord = {
      name,
      folder,
      installed: record,
      ...(manifest ? { manifest } : {}),
      seeded: Boolean(seed && official),
      official,
      enabled,
      compatible,
      ...(incompatibilityReason ? { incompatibilityReason } : {}),
      provides,
    };
    installed.set(name, installedRecord);
    if (enabled && compatible && manifest) {
      active.push({
        name,
        folder,
        manifest,
        seeded: installedRecord.seeded,
        materialized: true,
        official,
        provides,
      });
    }
  }

  const activeWithAgentSeeds: ActivePluginRecord[] = [...active];
  for (const seed of seeds.values()) {
    // Installed (including disabled or incompatible) copies shadow their seed.
    if (installed.has(seed.name)) continue;
    if (!seed.compatible || !seed.manifest.agents?.length) continue;
    activeWithAgentSeeds.push({
      name: seed.name,
      folder: seed.folder,
      manifest: seed.manifest,
      seeded: true,
      materialized: false,
      official: true,
      provides: seed.provides ?? [],
    });
  }

  const rank = (id: string) => {
    const index = (RECOMMENDED_AGENTS as readonly string[]).indexOf(id);
    return index >= 0 ? index : RECOMMENDED_AGENTS.length;
  };
  const declared: DeclaredPluginAgent[] = [];
  const seenAgentIds = new Set<string>();
  const rawAgents = activeWithAgentSeeds.flatMap((plugin) =>
    (plugin.manifest.agents ?? [])
      .filter((spec) => spec.driver === "acp")
      .map((spec) => ({
        spec,
        plugin: plugin.name,
        folder: plugin.folder,
        ...(plugin.manifest.icon ? { iconFile: plugin.manifest.icon } : {}),
        materialized: plugin.materialized,
      })),
  );
  rawAgents.sort((a, b) => rank(a.spec.id) - rank(b.spec.id) || a.plugin.localeCompare(b.plugin));
  for (const agent of rawAgents) {
    if (seenAgentIds.has(agent.spec.id)) continue;
    seenAgentIds.add(agent.spec.id);
    declared.push(agent);
  }

  return {
    revision,
    ...(release ? { release } : {}),
    installed,
    studioPlugins,
    active,
    seeds,
    activeWithAgentSeeds,
    agents: declared,
    knownNames,
  };
}

/**
 * Engine-owned plugin inventory. Caches the immutable snapshot until `refresh()` is called (or `plugins.json` changes
 * on disk), publishes revision updates to subscribers, and ensures every subsystem sees one consistent view.
 */
export class PluginInventory {
  readonly home: string;
  readonly release: string | undefined;
  readonly #stateFile: string;
  readonly #listeners = new Set<() => void>();
  #revision = 0;
  #stamp = "";
  #seedStamp = "";
  #envDir: string | undefined;
  #snapshot: PluginSnapshot | undefined;

  constructor(home: string, release?: string) {
    this.home = home;
    this.release = release;
    this.#stateFile = path.join(home, "plugins.json");
  }

  #currentSeedStamp(): string {
    const dir = bundledFolder(this.release);
    if (!dir) return "";
    const parts = [`${dir}:${fileStamp(dir)}`, fileStamp(path.join(dir, SEEDS_MANIFEST))];
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        parts.push(`${entry.name}:${fileStamp(path.join(dir, entry.name, MANIFEST))}`);
      }
    } catch {
      // Ignore transient seed folder read failures.
    }
    return parts.join("|");
  }

  snapshot(): PluginSnapshot {
    const stamp = fileStamp(this.#stateFile);
    const seedStamp = this.#currentSeedStamp();
    const envDir = process.env.OMG_PLUGINS_DIR;
    if (!this.#snapshot || this.#stamp !== stamp || this.#seedStamp !== seedStamp || this.#envDir !== envDir) {
      this.#revision++;
      this.#stamp = stamp;
      this.#seedStamp = seedStamp;
      this.#envDir = envDir;
      this.#snapshot = readPluginSnapshot(this.home, this.release, this.#revision);
    }
    return this.#snapshot;
  }

  /** Rebuilds the snapshot immediately (e.g. after dev manifest edits or committed installs) and notifies subscribers. */
  refresh(): PluginSnapshot {
    this.#revision++;
    this.#stamp = fileStamp(this.#stateFile);
    this.#seedStamp = this.#currentSeedStamp();
    this.#envDir = process.env.OMG_PLUGINS_DIR;
    this.#snapshot = readPluginSnapshot(this.home, this.release, this.#revision);
    for (const listener of this.#listeners) listener();
    return this.#snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
