// The agents plugins declare (manifest `agents`): the bundled plugins' always (their manifests come with Next and
// run nothing until a chat uses the agent), and the installed ones', which win. An "acp" agent gets the ACP driver;
// the engine's own drivers (Claude Code, Codex, Pi) are given by main.ts and win over any plugin's of the same id.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgentSpec, readAgents } from "../plugins/manifest.ts";
import { bundledFolder } from "../plugins/bundled.ts";
import { EngineError } from "../core/errors.ts";
import { programAt } from "../core/process.ts";
import { readStored, refuseUnreadable, stringsOf, writeStored } from "../core/stored.ts";
import { acpDriver, agentSetting } from "./acp.ts";
import { DESKTOP_PROGRAM, type AgentDriver } from "./driver.ts";

const MANIFEST = "omg-plugin.json";
/** After Pi, Claude Code and Codex (the engine's own). */
const RECOMMENDED = ["antigravity", "opencode"];

/** The agents of the plugin in `folder`, as its manifest lists them; none when it can't be read. */
function agentsIn(folder: string): AgentSpec[] {
  try {
    // Checked as the manifest is: a plugin with a bad list adds none.
    return readAgents((JSON.parse(readFileSync(path.join(folder, MANIFEST), "utf8")) as { agents?: unknown }).agents);
  } catch {
    return [];
  }
}

/** Installed plugin records in `home` (from plugins.json). */
function installedState(home: string): Record<string, { disabled?: boolean }> {
  try {
    return (JSON.parse(readFileSync(path.join(home, "plugins.json"), "utf8")) as { plugins?: Record<string, { disabled?: boolean }> }).plugins ?? {};
  } catch {
    return {};
  }
}

/** Active (non-disabled) installed plugin names in `home` (from plugins.json), sorted. */
export function installedPlugins(home: string): string[] {
  return Object.entries(installedState(home))
    .filter(([, value]) => !value?.disabled)
    .map(([name]) => name)
    .sort();
}

/** Every installed (including disabled) and shipped/market plugin name known in `home`. */
export function knownPluginNames(home: string): Set<string> {
  const names = new Set(Object.keys(installedState(home)));
  const bundled = bundledFolder();
  if (bundled) for (const name of readdirSync(bundled)) if (existsSync(path.join(bundled, name, MANIFEST))) names.add(name);
  return names;
}

/** The plugin folders to read, by name: bundled, then installed over them (excluding disabled plugins). */
export function pluginFolders(home: string): Map<string, string> {
  const folders = new Map<string, string>();
  const bundled = bundledFolder();
  if (bundled) for (const name of readdirSync(bundled).sort()) if (existsSync(path.join(bundled, name, MANIFEST))) folders.set(name, path.join(bundled, name));
  const map = installedState(home);
  for (const [name, value] of Object.entries(map)) if (value?.disabled) folders.delete(name);
  for (const name of Object.entries(map).filter(([, value]) => !value?.disabled).map(([name]) => name).sort()) folders.set(name, path.join(home, "plugins", name));
  return folders;
}

const cache = new Map<string, { stamp: string; drivers: Record<string, AgentDriver> }>();

/**
 * The ACP agents plugins declare, by id (the first plugin to declare an id has it). The same drivers come back while
 * the installed plugins are the same, so what they listed stays cached.
 */
export function pluginAgents(home: string): Record<string, AgentDriver> {
  const list = path.join(home, "plugins.json");
  const stamp = existsSync(list) ? String(statSync(list).mtimeMs) : "";
  const known = cache.get(home);
  if (known?.stamp === stamp) return known.drivers;
  const drivers: Record<string, AgentDriver> = {};
  const found = [...pluginFolders(home).values()].flatMap(agentsIn).filter((spec) => spec.driver === "acp");
  // The ones OhMyGame suggests first, in that order (docs/decisions.md), then the rest as their plugins come.
  const rank = (id: string) => (RECOMMENDED.includes(id) ? RECOMMENDED.indexOf(id) : RECOMMENDED.length);
  for (const spec of found.sort((a, b) => rank(a.id) - rank(b.id))) if (!drivers[spec.id]) drivers[spec.id] = acpDriver(spec);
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
const readPrograms = (home: string) => readStored(programsFile(home), {}, ({ version, ...programs }) => (version === 1 ? stringsOf(programs) : undefined));

/** Where the person said agents' programs are, by agent. */
export const agentPrograms = (home: string): Record<string, string> => Object.fromEntries(Object.entries(readPrograms(home).value).filter(([key]) => !key.includes("/")));

/** Where the person said a plugin's program is. */
export const pluginProgram = (home: string, plugin: string, program: string): string | undefined => readPrograms(home).value[`${plugin}/${program}`];

/** Whether an agent's program comes from the environment the engine started with, which Settings can't change. */
export const programFromEnv = (agent: string) => started.has(agentSetting(agent));

/**
 * Saves where a program is, as the person typed it (an absolute path, ~ for home, `"desktop"` for a desktop-bundled
 * agent CLI, or undefined to look for it again), by an agent's id or `<plugin>/<program>`; an agent's drivers use it
 * as `OMG_<AGENT>`. Returns the value saved.
 */
export function setProgram(home: string, key: string, typed: string | undefined): string | undefined {
  const trimmed = typed?.trim();
  const isDesktop = !key.includes("/") && trimmed === DESKTOP_PROGRAM;
  const file = isDesktop ? DESKTOP_PROGRAM : trimmed?.replace(/^~(?=$|[\\/])/, os.homedir());
  if (file !== undefined && !isDesktop && !(path.isAbsolute(file) && programAt(file)))
    throw new EngineError("invalid_input", `${typed} isn't a program on this computer: give the absolute path of its file.`);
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
