// Copies the OhMyGame app's settings into the legacy bridge's data folder.
// Only reads the app's folder; never writes, moves or locks anything in it.
import { cp, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../errors.ts";

/** Left behind: the work itself, caches, history, and what belongs to the running app. */
const SKIP_DATA = new Set([
  "projects",
  "removed-projects",
  "library",
  "cache",
  "examples-cache-v1",
  "tools",
  "plugin-assistant",
  "external-mcp",
  "background-running.json",
  "asset-studio-draft.json",
  ".DS_Store",
]);
const SKIP_PREFIX = [".ohmygame-owner-"];
/** From the text-model agent folder, only its settings. */
const PI_FILES = ["auth.json", "models.json", "models-store.json", "settings.json", "mcp.json"];

/** Where the desktop app keeps its user data on this system. */
export function defaultAppFolder(): string {
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "ohmygame");
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "ohmygame");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "ohmygame");
}

export interface ImportSummary {
  from: string;
  copied: string[];
  skipped: string[];
}

/** Copies settings from `appFolder` (the app's user data) into `dataDirectory`. */
export async function importSettings(appFolder: string, dataDirectory: string): Promise<ImportSummary> {
  const source = path.join(appFolder, "data");
  let names: string[];
  try {
    names = await readdir(source);
  } catch {
    throw new EngineError("not_found", `No OhMyGame data at ${source}.`, { next: "omg dev import-settings --from <the app's user data folder>" });
  }
  if (path.resolve(source) === path.resolve(dataDirectory)) throw new EngineError("invalid_input", "That is the bridge's own data folder.");
  const copied: string[] = [];
  const skipped: string[] = [];
  for (const name of names.sort()) {
    if (SKIP_DATA.has(name) || SKIP_PREFIX.some((prefix) => name.startsWith(prefix))) {
      skipped.push(name);
      continue;
    }
    await cp(path.join(source, name), path.join(dataDirectory, name), { recursive: true, force: true, preserveTimestamps: true, dereference: false });
    copied.push(name);
  }
  const pi = path.join(appFolder, "pi-agent");
  for (const name of PI_FILES) {
    const file = path.join(pi, name);
    if (!(await stat(file).catch(() => undefined))?.isFile()) continue;
    await cp(file, path.join(dataDirectory, "pi-agent", name), { force: true, preserveTimestamps: true });
    copied.push(`pi-agent/${name}`);
  }
  return { from: appFolder, copied, skipped };
}
