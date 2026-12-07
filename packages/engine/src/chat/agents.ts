// The agents plugins declare (manifest `agents`): the bundled plugins' always (their manifests come with Next and
// run nothing until a chat uses the agent), and the installed ones', which win. An "acp" agent gets the ACP driver;
// the engine's own drivers (Claude Code, Codex, Pi) are given by main.ts and win over any plugin's of the same id.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { type AgentSpec, readAgents } from "../plugins/manifest.ts";
import { bundledFolder } from "../plugins/bundled.ts";
import { acpDriver } from "./acp.ts";
import type { AgentDriver } from "./driver.ts";

const MANIFEST = "omg-plugin.json";
/** After Claude Code, Codex and Pi (the engine's own). */
const RECOMMENDED = ["gemini", "opencode", "antigravity"];

/** The agents of the plugin in `folder`, as its manifest lists them; none when it can't be read. */
function agentsIn(folder: string): AgentSpec[] {
  try {
    // Checked as the manifest is: a plugin with a bad list adds none.
    return readAgents((JSON.parse(readFileSync(path.join(folder, MANIFEST), "utf8")) as { agents?: unknown }).agents);
  } catch {
    return [];
  }
}

/** The plugin folders to read, by name: bundled, then installed over them. */
function pluginFolders(home: string): Map<string, string> {
  const folders = new Map<string, string>();
  const bundled = bundledFolder();
  if (bundled) for (const name of readdirSync(bundled).sort()) if (existsSync(path.join(bundled, name, MANIFEST))) folders.set(name, path.join(bundled, name));
  let installed: string[] = [];
  try {
    installed = Object.keys((JSON.parse(readFileSync(path.join(home, "plugins.json"), "utf8")) as { plugins?: Record<string, unknown> }).plugins ?? {});
  } catch {
    installed = [];
  }
  for (const name of installed.sort()) folders.set(name, path.join(home, "plugins", name));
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
