// beta.5.15: brings this app's projects and settings to the new OhMyGame through its own command line (`omg`), so
// the new app keeps no code for this app's files. Each project's canvas is first brought up to date by this app's
// own code (a version 1 board becomes one file, `.ohmygame/assets.json` version 2), then its `canvas/` goes where the
// new app keeps it, `.ohmygame/canvas`. Keys, custom providers and a manual proxy go in only where the new app has
// none. Chats stay here: each can be copied as text from its menu. Nothing of this app's own is changed but the
// canvas upgrade it would do on opening the project, so it goes on working as it did.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { isDesignCanvasFile } from "./canvas-files.js";
import os from "node:os";
import path from "node:path";
import { parse } from "jsonc-parser";
import type { MoveOverReport } from "../shared/move-over.js";

/** The new app's `omg`, as its installer leaves it. */
export function newOmg(home = os.homedir(), platform = process.platform, env = process.env): string {
  if (platform === "win32") return path.join(env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "omg", "bin", "omg.exe");
  return path.join(env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "omg", "bin", "omg");
}

export interface MoveOverProject {
  id: string;
  name: string;
  type: string;
  workspacePath: string;
  pluginType?: { id: string };
}

export interface MoveOverOptions {
  omg: string;
  dataDirectory: string;
  piAgentDirectory: string;
  projects: MoveOverProject[];
  /** Writes the project's canvas as this version does, as opening it would. */
  upgradeCanvas: (project: MoveOverProject) => Promise<void>;
  /** Plugins' keys: the plugin's id, the field's name and its value. */
  pluginSecrets: () => { plugin: string; name: string; value: string }[];
  /** The proxy set by hand, when one is. */
  proxy?: string;
  home?: string;
}

/** Pi's provider names the new app has a provider for, by its id; the rest stay. */
const PI_PROVIDERS: Record<string, string> = {
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  openrouter: "openrouter",
  deepseek: "deepseek",
  minimax: "minimax",
  xai: "xai",
  mistral: "mistral",
  groq: "groq",
  moonshotai: "moonshot",
};
/** Plugins whose `apiKey` is a provider's key in the new app, by the plugin's name. */
const PLUGIN_PROVIDERS: Record<string, string> = {
  openai: "openai",
  gemini: "google",
  openrouter: "openrouter",
  fal: "fal",
  volcengine: "volcengine",
  minimax: "minimax",
  elevenlabs: "elevenlabs",
  meshy: "meshy",
  tripo: "tripo",
  hyper3d: "hyper3d",
};
const CUSTOM_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages", "openai-images"]);
/** Left behind when copying: installed again from package.json. */
const NOT_COPIED = new Set(["node_modules"]);

type Json = Record<string, any>;

/** A JSON file, comments and trailing commas allowed as Pi's models.json has them; undefined when it can't be read. */
async function readJson(file: string): Promise<Json | undefined> {
  try {
    const value = parse(await readFile(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the new app's command with JSON input on stdin (keys never go on its command line); its result's data. */
function omg(binary: string, args: string[], input?: unknown, cwd?: string): Promise<Json> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [...args, "--json", ...(input === undefined ? [] : ["--input", "-"]), "--yes"], { cwd, timeout: 120_000, windowsHide: true }, (error, stdout) => {
      let answer: Json | undefined;
      try {
        answer = JSON.parse(stdout) as Json;
      } catch {
        // Not JSON: the error says why.
      }
      if (answer?.ok) resolve((answer.result?.data ?? {}) as Json);
      else reject(new Error(answer?.error?.message ?? error?.message ?? "omg failed"));
    });
    // A command that ends before reading its input closes the pipe; its answer says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input === undefined ? "" : JSON.stringify(input));
  });
}

/** A folder from a project's name, free in `parent`. */
function freeFolder(parent: string, name: string): string {
  // oxlint-disable-next-line no-control-regex -- control characters can't be in a folder's name
  const base = name.replace(/[\\/<>:"|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").replace(/^\.+/, "").trim().slice(0, 80) || "Untitled project";
  for (let number = 1; ; number++) {
    const candidate = path.join(parent, number === 1 ? base : `${base} ${number}`);
    // Not a folder of that name, nor one a stopped copy left: neither is ours to fill.
    if (!existsSync(candidate) && !existsSync(`${candidate}.moving`)) return candidate;
  }
}

/**
 * The files Design keeps in `canvas/` (isDesignCanvasFile) into `.ohmygame/canvas`, where the new app keeps them; the
 * game's own files there stay. Built beside, then put in place, so a stopped move starts again. From a copy they
 * move; in the person's own folder this app keeps its canvas, so the new app gets one of its own. Documents sit one
 * folder deeper, so their links to the project's files (`../../assets/hero.png`) gain a `../`.
 */
async function moveCanvas(root: string, move: boolean): Promise<void> {
  const canvas = path.join(root, "canvas");
  const kept = path.join(root, ".ohmygame", "canvas");
  if (!existsSync(path.join(canvas, "index.json")) || existsSync(kept)) return;
  const files: string[] = [];
  for (const entry of await readdir(canvas, { withFileTypes: true })) {
    if (entry.isFile() && isDesignCanvasFile(["canvas", entry.name])) files.push(entry.name);
    else if (entry.isDirectory())
      for (const inner of await readdir(path.join(canvas, entry.name), { withFileTypes: true })) if (inner.isFile() && isDesignCanvasFile(["canvas", entry.name, inner.name])) files.push(`${entry.name}/${inner.name}`);
  }
  const building = `${kept}.moving`;
  await rm(building, { recursive: true, force: true });
  for (const file of files) {
    const to = path.join(building, ...file.split("/"));
    await mkdir(path.dirname(to), { recursive: true });
    if (file.startsWith("documents/")) await writeFile(to, (await readFile(path.join(canvas, ...file.split("/")), "utf8")).replaceAll("](../../", "](../../../"));
    else await copyFile(path.join(canvas, ...file.split("/")), to);
  }
  await rename(building, kept);
  if (!move) return;
  for (const file of files) await rm(path.join(canvas, ...file.split("/")), { force: true });
  // The folders they leave empty, then canvas/ itself if nothing of the game's is in it.
  for (const folder of [...new Set(files.flatMap((file) => (file.includes("/") ? [file.split("/")[0]!] : [])))]) await rmdir(path.join(canvas, folder)).catch(() => {});
  await rmdir(canvas).catch(() => {});
}

/** Brings over what isn't there yet; again later, only what is new. */
export async function moveOver(options: MoveOverOptions): Promise<MoveOverReport> {
  const report: MoveOverReport = { projects: [], keys: [], providers: [], proxy: false, failed: [] };
  const doneFile = path.join(options.dataDirectory, "moved-over.json");
  const done = ((await readJson(doneFile))?.projects ?? {}) as Record<string, string>;
  const save = async () => {
    await writeFile(`${doneFile}.tmp`, `${JSON.stringify({ version: 1, projects: done }, null, 2)}\n`);
    await rename(`${doneFile}.tmp`, doneFile);
  };
  const folder = (await omg(options.omg, ["config", "get", "projects.folder"]).catch(() => ({}) as Json)).value as string | undefined;
  const into = folder || path.join(options.home ?? os.homedir(), "Games");
  const ownFolder = path.join(options.dataDirectory, "projects") + path.sep;

  for (const project of options.projects) {
    if (project.type === "plugin" || !existsSync(project.workspacePath)) continue;
    if (done[project.id] && existsSync(done[project.id]!)) continue;
    try {
      // The new app reads only the canvas as this version writes it: a project whose canvas can't be brought up to
      // date waits, and comes the next time.
      try {
        await options.upgradeCanvas(project);
      } catch (cause) {
        report.failed.push(`${project.name}: its canvas can't be updated, so it stays here for now (${(cause as Error).message})`);
        continue;
      }
      const inApp = project.workspacePath.startsWith(ownFolder);
      let root = project.workspacePath;
      if (inApp) {
        // Out of this app's folder into an ordinary one, beside, then moved into place: a stop leaves no half project.
        root = freeFolder(into, project.name);
        await mkdir(into, { recursive: true });
        await cp(project.workspacePath, `${root}.moving`, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: (source) => !NOT_COPIED.has(path.basename(source)) });
        await rename(`${root}.moving`, root);
      }
      await moveCanvas(root, inApp);
      // As this app does for a folder that names no type.
      if (!existsSync(path.join(root, "ohmygame.json"))) await writeFile(path.join(root, "ohmygame.json"), `${JSON.stringify({ type: project.pluginType?.id ?? "general" }, null, 2)}\n`);
      const { root: listed } = await omg(options.omg, ["init"], undefined, root);
      done[project.id] = (listed as string | undefined) ?? root;
      await save();
      report.projects.push(done[project.id]!);
    } catch (cause) {
      report.failed.push(`${project.name}: ${(cause as Error).message}`);
    }
  }

  const providers = ((await omg(options.omg, ["provider", "list"]).catch(() => ({}) as Json)).providers ?? []) as { id: string; set: boolean; custom?: unknown; title: string }[];
  const keys = new Map<string, string>();
  const offer = (id: string | undefined, value: unknown) => {
    if (id && typeof value === "string" && value.trim() && !keys.has(id) && providers.some((provider) => provider.id === id && !provider.set)) keys.set(id, value.trim());
  };
  // Pi's keys, and its custom providers (models.json, keys by the same name in auth.json).
  const auth = (await readJson(path.join(options.piAgentDirectory, "auth.json"))) ?? {};
  for (const [name, entry] of Object.entries(auth)) if (entry?.type === "api_key") offer(PI_PROVIDERS[name], entry.key);
  const custom = ((await readJson(path.join(options.piAgentDirectory, "models.json")))?.providers ?? {}) as Record<string, Json>;
  for (const [name, provider] of Object.entries(custom)) {
    const title = typeof provider.name === "string" && provider.name.trim() ? provider.name.trim() : name;
    if (!name.startsWith("custom-") || !CUSTOM_APIS.has(provider.api) || typeof provider.baseUrl !== "string") continue;
    if (providers.some((each) => each.custom && each.title.toLowerCase() === title.toLowerCase())) continue;
    const models = (Array.isArray(provider.models) ? provider.models : []).map((model: Json) => model?.id).filter((id: unknown) => typeof id === "string");
    const key = auth[name]?.type === "api_key" && typeof auth[name].key === "string" ? auth[name].key : undefined;
    try {
      await omg(options.omg, ["provider", "add"], { name: title, url: provider.baseUrl, api: provider.api, ...(models.length ? { models } : {}), ...(key ? { key } : {}) });
      report.providers.push(title);
    } catch (cause) {
      report.failed.push(`${title}: ${(cause as Error).message}`);
    }
  }
  // Keys this app kept in files of their own, and plugins' keys that are a provider's.
  for (const id of ["meshy", "tripo"]) offer(id, (await readJson(path.join(options.dataDirectory, `${id}.json`)))?.apiKey);
  // A plugin's id is publisher/name.
  for (const secret of options.pluginSecrets()) if (secret.name === "apiKey") offer(PLUGIN_PROVIDERS[secret.plugin.split(/[/:]/).pop()!], secret.value);
  for (const [id, value] of keys) {
    try {
      await omg(options.omg, ["provider", "key"], { provider: id, value });
      report.keys.push(id);
    } catch (cause) {
      report.failed.push(`${id}: ${(cause as Error).message}`);
    }
  }

  if (options.proxy) {
    // Only over nothing: a proxy that can't be read is left alone.
    const set = await omg(options.omg, ["config", "get", "network.proxy"]).then(
      (data) => data.value as string | undefined,
      (cause: Error) => (report.failed.push(`proxy: ${cause.message}`), "unknown"),
    );
    if (!set) {
      await omg(options.omg, ["config", "set"], { key: "network.proxy", value: options.proxy }).then(
        () => (report.proxy = true),
        (cause: Error) => report.failed.push(`proxy: ${cause.message}`),
      );
    }
  }
  // An error may quote what it was given: no key or proxy password leaves in the report.
  const secrets = [...keys.values(), ...Object.values(auth).map((entry) => entry?.key), proxyPassword(options.proxy)].filter((secret): secret is string => typeof secret === "string" && secret.length > 0);
  report.failed = report.failed.map((line) => secrets.reduce((text, secret) => text.replaceAll(secret, "***"), line));
  return report;
}


function proxyPassword(proxy: string | undefined): string | undefined {
  try {
    return proxy ? decodeURIComponent(new URL(proxy).password) : undefined;
  } catch {
    return undefined;
  }
}
