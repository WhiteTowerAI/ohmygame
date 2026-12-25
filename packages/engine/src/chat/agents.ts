// The agents plugins declare (manifest `agents`): the bundled plugins' always (their manifests come with Next and
// run nothing until a chat uses the agent), and the installed ones', which win. An "acp" agent gets the ACP driver;
// the engine's own drivers (Claude Code, Codex, Pi) are given by main.ts and win over any plugin's of the same id.
import { expandTilde } from "../core/relative.ts";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { type AgentSpec, iconOf, installedPlugins, installedState, MANIFEST, readAgents } from "../plugins/manifest.ts";
import { bundledFolder, excludedFromBundle } from "../plugins/bundled.ts";
import { EngineError } from "../core/errors.ts";
import { programAt } from "../core/process.ts";
import { cachedFile, parseJson, readStored, refuseUnreadable, stringsOf, writeStored } from "../core/stored.ts";
import { acpDriver, agentSetting } from "./acp.ts";
import type { AgentDriver } from "./driver.ts";

/** After Pi, Claude Code and Codex (the engine's own). */
const RECOMMENDED = ["antigravity", "opencode"];

interface DeclaredAgent {
  spec: AgentSpec;
  plugin: string;
  folder: string;
  iconFile?: string;
}

/** The agents of the plugin in `folder`, as its manifest lists them; none when it can't be read. */
function agentsIn(plugin: string, folder: string): DeclaredAgent[] {
  try {
    // Checked as the manifest is: a plugin with a bad list adds none.
    const parsed = parseJson(readFileSync(path.join(folder, MANIFEST), "utf8")) as { agents?: unknown; icon?: unknown };
    const iconFile = typeof parsed.icon === "string" && parsed.icon.trim() ? parsed.icon.trim() : undefined;
    return readAgents(parsed.agents).map((spec) => ({ spec, plugin, folder, ...(iconFile ? { iconFile } : {}) }));
  } catch {
    return [];
  }
}

/** Every installed (including disabled) and shipped/market plugin name known in `home`. */
export function knownPluginNames(home: string): Set<string> {
  const names = new Set(Object.keys(installedState(home)));
  const bundled = bundledFolder();
  if (bundled) for (const name of readdirSync(bundled)) if (existsSync(path.join(bundled, name, MANIFEST))) names.add(name);
  return names;
}

/**
 * The plugin folders to read, by name: bundled (not the market ones a checkout keeps beside them, which come only
 * once installed), then installed over them (excluding disabled plugins).
 */
export function pluginFolders(home: string): Map<string, string> {
  const folders = new Map<string, string>();
  const bundled = bundledFolder();
  const excluded = bundled ? excludedFromBundle(bundled) : new Set<string>();
  if (bundled) for (const name of readdirSync(bundled).sort()) if (!excluded.has(name) && existsSync(path.join(bundled, name, MANIFEST))) folders.set(name, path.join(bundled, name));
  const map = installedState(home);
  for (const [name, value] of Object.entries(map)) if (value?.disabled) folders.delete(name);
  for (const name of installedPlugins(home)) folders.set(name, path.join(home, "plugins", name));
  return folders;
}

const cache = new Map<string, { stamp: string; drivers: Record<string, AgentDriver> }>();

/** Drops the cached plugin agent drivers for `home` (or all homes) so plugin install/remove/dev-reload takes effect immediately. */
export function invalidatePluginAgents(home?: string): void {
  if (home === undefined) cache.clear();
  else cache.delete(home);
}

/**
 * The ACP agents plugins declare, by id (the first plugin to declare an id has it). The same drivers come back while
 * the installed plugins are the same, so what they listed stays cached.
 */
export function pluginAgents(home: string): Record<string, AgentDriver> {
  const list = path.join(home, "plugins.json");
  let stamp = "";
  if (existsSync(list)) {
    const info = statSync(list);
    stamp = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
  }
  const known = cache.get(home);
  if (known?.stamp === stamp) return known.drivers;
  const drivers: Record<string, AgentDriver> = {};
  const found = [...pluginFolders(home).entries()]
    .flatMap(([plugin, folder]) => agentsIn(plugin, folder))
    .filter(({ spec }) => spec.driver === "acp");
  // The ones OhMyGame suggests first, in that order (docs/decisions.md), then the rest as their plugins come.
  const rank = (id: string) => (RECOMMENDED.includes(id) ? RECOMMENDED.indexOf(id) : RECOMMENDED.length);
  for (const { spec, plugin, folder, iconFile } of found.sort((a, b) => rank(a.spec.id) - rank(b.spec.id))) {
    if (!drivers[spec.id]) {
      drivers[spec.id] = acpDriver(spec, {
        plugin,
        ...(iconFile ? { icon: () => iconOf(folder, { icon: iconFile }) } : {}),
      });
    }
  }
  cache.set(home, { stamp, drivers });
  return drivers;
}

/** Agents' programs set when the engine started (`OMG_CLAUDE`…): they win over Settings' (tests block real agents so). */
const started = new Set(Object.keys(process.env).filter((name) => name.startsWith("OMG_")));
/** The variables set from Settings, to clear when one is taken out. */
const fromSettings = new Set<string>();
const programsFile = (home: string) => path.join(home, "programs.json");

/**
 * Where the person said programs are, when OhMyGame didn't find them: an agent's by its id (Settings › Agent,
 * `omg chat program`), a plugin's as `<plugin>/<program>` (its page in Plugins, `omg plugin program`).
 */
const readProgramsFile = cachedFile((file) => readStored(file, {}, ({ version, ...programs }) => (version === 1 ? stringsOf(programs) : undefined)));
const readPrograms = (home: string) => readProgramsFile(programsFile(home));

/** Where the person said agents' programs are, by agent. */
export const agentPrograms = (home: string): Record<string, string> => Object.fromEntries(Object.entries(readPrograms(home).value).filter(([key]) => !key.includes("/")));

/** Where the person said a plugin's program is. */
export const pluginProgram = (home: string, plugin: string, program: string): string | undefined => readPrograms(home).value[`${plugin}/${program}`];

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
