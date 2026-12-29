// The agents plugins declare (manifest `agents`), projected from the shared PluginInventory (respecting disabled
// state and `minAppVersion` compatibility). An "acp" agent gets the ACP driver; the engine's own drivers (Claude Code,
// Codex, Pi) are given by main.ts and win over any plugin's of the same id.
import { expandTilde } from "../core/relative.ts";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { iconOf, MANIFEST } from "../plugins/manifest.ts";
import { type PluginSnapshot, readPluginSnapshot } from "../plugins/inventory.ts";
import { bundledFolder, SEEDS_MANIFEST } from "../plugins/seeds.ts";
import { EngineError } from "../core/errors.ts";
import { programAt } from "../core/process.ts";
import { readStored, refuseUnreadable, stringsOf, writeStored } from "../core/stored.ts";
import { acpDriver, agentSetting } from "./acp.ts";
import type { AgentDriver } from "./driver.ts";

/** Every installed (including disabled/studio) and shipped seed plugin name known in `home`. */
export function knownPluginNames(home: string, snapshot?: PluginSnapshot): Set<string> {
  return new Set((snapshot ?? readPluginSnapshot(home)).knownNames);
}

/**
 * The active, version-compatible plugin folders by name: materialized enabled plugins plus non-shadowed agent seeds.
 */
export function pluginFolders(home: string, snapshot?: PluginSnapshot): Map<string, string> {
  const current = snapshot ?? readPluginSnapshot(home);
  const folders = new Map<string, string>();
  for (const record of current.installed.values()) {
    if (record.enabled && record.compatible) folders.set(record.name, record.folder);
  }
  for (const plugin of current.activeWithAgentSeeds) {
    if (!folders.has(plugin.name)) folders.set(plugin.name, plugin.folder);
  }
  return folders;
}

const snapshotCache = new WeakMap<PluginSnapshot, Record<string, AgentDriver>>();
const fallbackCache = new Map<string, { stamp: string; drivers: Record<string, AgentDriver> }>();

function statStamp(file: string): string {
  try {
    const info = statSync(file);
    return `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
  } catch {
    return "";
  }
}

function fallbackStamp(home: string): string {
  const parts = [statStamp(path.join(home, "plugins.json")), process.env.OMG_PLUGINS_DIR ?? ""];
  const seedDir = bundledFolder();
  if (seedDir) {
    parts.push(`${seedDir}:${statStamp(seedDir)}`, statStamp(path.join(seedDir, SEEDS_MANIFEST)));
    try {
      for (const entry of readdirSync(seedDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        parts.push(`${entry.name}:${statStamp(path.join(seedDir, entry.name, MANIFEST))}`);
      }
    } catch {
      // Ignore transient seed folder read failures.
    }
  }
  return parts.join("|");
}

/** Drops the cached plugin agent drivers for `home` (or all homes) so plugin install/remove/dev-reload takes effect immediately. */
export function invalidatePluginAgents(home?: string): void {
  if (home === undefined) fallbackCache.clear();
  else fallbackCache.delete(home);
}

/**
 * The ACP agents plugins declare, by id (the first plugin to declare an id has it). Snapshot-backed lookups key by
 * immutable `PluginSnapshot` identity so engine restarts and standalone snapshots never collide on revision numbers.
 */
export function pluginAgents(home: string, snapshot?: PluginSnapshot): Record<string, AgentDriver> {
  if (snapshot) {
    const cached = snapshotCache.get(snapshot);
    if (cached) return cached;
    const drivers: Record<string, AgentDriver> = {};
    for (const { spec, plugin, folder, iconFile } of snapshot.agents) {
      if (!drivers[spec.id]) {
        drivers[spec.id] = acpDriver(spec, {
          plugin,
          ...(iconFile ? { icon: () => iconOf(folder, { icon: iconFile }) } : {}),
        });
      }
    }
    snapshotCache.set(snapshot, drivers);
    return drivers;
  }
  const stamp = fallbackStamp(home);
  const known = fallbackCache.get(home);
  if (known?.stamp === stamp) return known.drivers;
  const current = readPluginSnapshot(home);
  const drivers: Record<string, AgentDriver> = {};
  for (const { spec, plugin, folder, iconFile } of current.agents) {
    if (!drivers[spec.id]) {
      drivers[spec.id] = acpDriver(spec, {
        plugin,
        ...(iconFile ? { icon: () => iconOf(folder, { icon: iconFile }) } : {}),
      });
    }
  }
  fallbackCache.set(home, { stamp, drivers });
  return drivers;
}

/** Agents' programs set when the engine started (`OMG_CLAUDE`…): they win over Settings' (tests block real agents so). */
const started = new Set(Object.keys(process.env).filter((name) => name.startsWith("OMG_") && Boolean(process.env[name])));
/** The variables set from Settings, to clear when one is taken out. */
const fromSettings = new Set<string>();
const programsFile = (home: string) => path.join(home, "programs.json");

/**
 * Where the person said programs are, when OhMyGame didn't find them: an agent's by its id (Settings › Agent,
 * `omg chat program`), a plugin's as `<plugin>/<program>` (its page in Plugins, `omg plugin program`).
 */
const readPrograms = (home: string) => readStored(programsFile(home), {}, ({ version, ...programs }) => (version === 1 ? stringsOf(programs) : undefined));

/** Where the person said agents' programs are, by agent. */
export const agentPrograms = (home: string): Record<string, string> => Object.fromEntries(Object.entries(readPrograms(home).value).filter(([key]) => !key.includes("/")));

/** Where the person said a plugin's program is. */
export const pluginProgram = (home: string, plugin: string, program: string): string | undefined => readPrograms(home).value[`${plugin}/${program}`];

/** All saved `<plugin>/<program>` overrides for `plugin`. */
export const pluginPrograms = (home: string, plugin: string): [string, string][] => {
  const prefix = `${plugin}/`;
  return Object.entries(readPrograms(home).value)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, value]) => [key.slice(prefix.length), value]);
};

/** Whether an agent's program comes from the environment the engine started with, which Settings can't change. */
export const programFromEnv = (agent: string) => started.has(agentSetting(agent));

/**
 * Saves where a program is, as the person typed it (an absolute path, ~ for home; undefined: look for it again), by an
 * agent's id or `<plugin>/<program>`; an agent's drivers use it as `OMG_<AGENT>`. Returns the path saved.
 */
export function setProgram(home: string, key: string, typed: string | undefined): string | undefined {
  const file = typed === undefined ? undefined : expandTilde(typed.trim());
  if (file !== undefined && !(path.isAbsolute(file) && programAt(file))) throw new EngineError("invalid_input", `${typed} isn't a program on this computer: give the absolute path of its file.`);
  const stored = readPrograms(home);
  refuseUnreadable(stored, programsFile(home));
  const programs = { ...stored.value };
  if (file === undefined) delete programs[key];
  else programs[key] = file;
  writeStored(programsFile(home), { version: 1, ...programs });
  if (!key.includes("/")) useAgentPrograms(home);
  return file;
}

/** The drivers read `OMG_<AGENT>`: set from Settings where the engine wasn't started with one. */
export function useAgentPrograms(home: string): void {
  // An engine started by one that set these (an update's relaunch) got them from Settings, not the person.
  for (const [agent, file] of Object.entries(agentPrograms(home))) if (process.env[agentSetting(agent)] === file && started.delete(agentSetting(agent))) fromSettings.add(agentSetting(agent));
  for (const name of fromSettings) delete process.env[name];
  fromSettings.clear();
  for (const [agent, file] of Object.entries(agentPrograms(home))) {
    const name = agentSetting(agent);
    if (started.has(name)) continue;
    process.env[name] = file;
    fromSettings.add(name);
  }
}
