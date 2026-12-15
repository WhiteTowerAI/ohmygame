// Migrates beta.5.15 settings, provider keys, custom providers, plugins, MCP servers,
// global Skills, UI preferences and external-agent setup to Beta 6 through `omg` CLI.
// Every migration step is strictly additive: values already configured in Beta 6 are never overwritten.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import type { MoveOverReport, MoveOverUiPrefs } from "../shared/move-over.js";
import { OFFICIAL_V3_PLUGINS, type UnmigratedPluginInput } from "./move-over-projects.js";
import { replaceFile } from "./replace-file.js";

export type Json = Record<string, any>;

export interface MoveOverInstalledPlugin {
  id: string;
  root?: string;
  official?: boolean;
}

export interface MoveOverMcpServer {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface MigrateSettingsOptions {
  omg: string;
  dataDirectory: string;
  piAgentDirectory: string;
  pluginSecrets: () => { plugin: string; name: string; value: string }[];
  installedPlugins?: MoveOverInstalledPlugin[];
  extraV3Plugins?: string[];
  projectStars?: { root: string; plugins: string[] }[];
  mcpServers?: MoveOverMcpServer[];
  uiPrefs?: MoveOverUiPrefs;
  proxy?: string;
  proxyBypass?: string;
  projectsFolder?: string;
  /** Already migrated `projects.folder` earlier during project relocation. */
  projectsFolderHandled?: boolean;
  externalMcpEnabled?: boolean;
  /** True when `omg` is running from a temporary macOS upgrade staging directory. */
  stagedBinary?: boolean;
  home?: string;
  env?: NodeJS.ProcessEnv;
  report: MoveOverReport;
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

/** Plugins whose `apiKey` is a provider's key in the new app, by the plugin's short name. */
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

/** Retired legacy media provider plugins whose keys migrate to Beta 6 built-in providers/configs. */
const RETIRED_MEDIA_PLUGINS = new Set([
  "openai",
  "gemini",
  "openrouter",
  "fal",
  "volcengine",
  "seedance",
  "doubao-voice",
  "minimax",
  "elevenlabs",
  "meshy",
  "tripo",
  "hyper3d",
]);

/** Retired legacy skill plugins already converted into global skills. */
const RETIRED_SKILL_PLUGIN_IDS = new Set([
  "ohmygame/web-game-studio",
  "ohmygame/game-studio",
]);

const CUSTOM_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "openai-images",
]);

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const VALID_ANSWER_AFTER = new Set([60, 180, 300]);
const VALID_HISTORY_DAYS = new Set([7, 30, 90, 365]);
const VALID_SEARCH_PROVIDERS = new Set(["exa", "parallel", "custom"]);
const VALID_CUSTOM_TOOL = /^[A-Za-z0-9_.-]{1,64}$/;
const VALID_MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const VALID_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** A JSON file, comments and trailing commas allowed as Pi's models.json has them; undefined when it can't be read. */
export async function readJson(file: string): Promise<Json | undefined> {
  try {
    const value = parseJsonc(await readFile(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

export async function writeAtomicText(file: string, content: string | Uint8Array, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, {
      ...(typeof content === "string" ? { encoding: "utf8" as const } : {}),
      flag: "wx",
      ...(mode !== undefined ? { mode } : {}),
    });
    await replaceFile(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

/** Available free bytes on the volume holding `directory` (walking up to the nearest existing ancestor); undefined if unsupported. */
export async function availableDiskBytes(directory: string): Promise<number | undefined> {
  let probe = path.resolve(directory);
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const info = await statfs(probe);
    const bytes = Number(info.bavail) * Number(info.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the new app's command with JSON input on stdin (secrets never go on argv); resolves its result's data. */
export function omg(binary: string, args: string[], input?: unknown, cwd?: string): Promise<Json> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      [...args, "--json", ...(input === undefined ? [] : ["--input", "-"]), "--yes"],
      { cwd, timeout: 120_000, windowsHide: true },
      (error, stdout) => {
        let answer: Json | undefined;
        try {
          answer = JSON.parse(stdout) as Json;
        } catch {
          // Not JSON: the error says why.
        }
        if (answer?.ok) resolve((answer.result?.data ?? {}) as Json);
        else reject(new Error(answer?.error?.message ?? error?.message ?? "omg failed"));
      },
    );
    // A command that ends before reading its input closes the pipe; its answer says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input === undefined ? "" : JSON.stringify(input));
  });
}

/** Plain CLI `omg status --json` (returns `{ home?: string, ... }` or `{}`). */
export function omgStatus(binary: string): Promise<Json> {
  return new Promise((resolve) => {
    const child = execFile(binary, ["status", "--json"], { timeout: 30_000, windowsHide: true }, (_error, stdout) => {
      try {
        const answer = JSON.parse(stdout) as Json;
        if (answer?.ok && answer.result?.data && typeof answer.result.data === "object") {
          resolve(answer.result.data as Json);
          return;
        }
      } catch {
        // Fallback handled by caller.
      }
      resolve({});
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

/** Plain CLI `omg setup [agent]` (installs the Beta 6 skill & MCP wiring for external coding agents). */
export function omgSetup(binary: string, agent?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = agent ? ["setup", agent] : ["setup"];
    const child = execFile(binary, args, { timeout: 60_000, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) resolve();
      else reject(new Error((stderr || stdout || error.message).trim()));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

/** Classifies installed legacy plugins into official Beta 6 v3 names vs. unmigrated plugins to archive. */
export function classifyLegacyPlugins(installedPlugins: readonly MoveOverInstalledPlugin[]): {
  v3Plugins: string[];
  unmigratedPlugins: UnmigratedPluginInput[];
} {
  const v3Plugins: string[] = [];
  const seenV3 = new Set<string>();
  const unmigratedPlugins: UnmigratedPluginInput[] = [];
  const seenUnmigrated = new Set<string>();

  for (const plugin of installedPlugins) {
    const id = plugin.id.trim();
    if (!id) continue;
    const shortName = id.split(/[/:]/).pop() ?? id;
    const slash = id.indexOf("/");
    const publisher = slash > 0 ? id.slice(0, slash).toLowerCase() : undefined;
    const isOfficial = plugin.official === true || publisher === undefined || publisher === "ohmygame";
    const mapped = isOfficial ? (OFFICIAL_V3_PLUGINS[shortName] ?? OFFICIAL_V3_PLUGINS[id]) : undefined;
    if (mapped) {
      if (!seenV3.has(mapped)) {
        seenV3.add(mapped);
        v3Plugins.push(mapped);
      }
      continue;
    }
    if (isOfficial && (RETIRED_MEDIA_PLUGINS.has(shortName) || RETIRED_SKILL_PLUGIN_IDS.has(id.toLowerCase()))) {
      continue;
    }
    if (!seenUnmigrated.has(id)) {
      seenUnmigrated.add(id);
      unmigratedPlugins.push({
        id,
        ...(plugin.root ? { root: plugin.root } : {}),
        reason: "Legacy v2 plugin has no automatic Beta 6 equivalent",
      });
    }
  }
  return { v3Plugins, unmigratedPlugins };
}

const MIN_REDACT_SECRET_LENGTH = 6;

/** Replaces every known secret occurrence (longest first) with `"***"`. */
export function redactReportSecrets(failed: string[], secrets: Iterable<string>): string[] {
  const list = [
    ...new Set([...secrets].filter((secret) => typeof secret === "string" && secret.length >= MIN_REDACT_SECRET_LENGTH)),
  ].sort((a, b) => b.length - a.length);
  if (!list.length) return failed;
  return failed.map((line) => list.reduce((text, secret) => text.replaceAll(secret, "***"), line));
}

function proxyPasswords(proxy: string | undefined): string[] {
  if (!proxy) return [];
  try {
    const raw = new URL(proxy).password;
    if (!raw) return [];
    const results = [raw];
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded && decoded !== raw) results.push(decoded);
    } catch {
      // Malformed percent-encoding: keep raw password for redaction.
    }
    return results;
  } catch {
    return [];
  }
}

function officialPluginShortName(plugin: string): string | undefined {
  const trimmed = plugin.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const publisher = trimmed.slice(0, slash);
    if (publisher.toLowerCase() !== "ohmygame") return undefined;
    return trimmed.slice(slash + 1).split(":")[0] || undefined;
  }
  return trimmed.split(":").pop() || undefined;
}

const sameMcpName = (a: string, b: string) => a.toLowerCase().replace(/-/g, "_") === b.toLowerCase().replace(/-/g, "_");

function sanitizeMcpName(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return VALID_MCP_NAME.test(cleaned) ? cleaned : undefined;
}

/** Migrates all settings, keys, providers, plugins, MCP servers, skills, UI prefs and legacy agent wiring. */
export async function migrateSettings(options: MigrateSettingsOptions): Promise<{
  unmigratedPlugins: UnmigratedPluginInput[];
  secrets: string[];
}> {
  const { omg: binary, dataDirectory, piAgentDirectory, report } = options;
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const secretSet = new Set<string>();
  const remember = (value: unknown) => {
    const trimmed = nonEmpty(value);
    if (trimmed) secretSet.add(trimmed);
  };

  // 1. Official v3 market plugin reinstall (before plugin config so plugins like sketchfab are loaded).
  const pluginSecrets = options.pluginSecrets();
  const { v3Plugins, unmigratedPlugins } = classifyLegacyPlugins(options.installedPlugins ?? []);
  const wantedV3 = [...new Set([...v3Plugins, ...(options.extraV3Plugins ?? [])])];
  const installedV3 = new Set<string>();
  let pluginListOk = false;
  if (wantedV3.length || pluginSecrets.some((s) => officialPluginShortName(s.plugin) === "sketchfab")) {
    const listed = await omg(binary, ["plugin", "list"]).then(
      (data) => {
        pluginListOk = true;
        return (data.plugins ?? []) as { name: string }[];
      },
      () => [] as { name: string }[],
    );
    for (const plugin of listed) {
      if (typeof plugin?.name === "string") installedV3.add(plugin.name);
    }
  }
  for (const name of wantedV3) {
    if (installedV3.has(name)) continue;
    try {
      await omg(binary, ["plugin", "add"], { source: name });
      installedV3.add(name);
      report.plugins.push(name);
    } catch (cause) {
      report.failed.push(`${name}: ${errorMessage(cause)}`);
    }
  }
  for (const { root, plugins } of options.projectStars ?? []) {
    for (const name of plugins) {
      await omg(binary, ["plugin", "star"], { name, starred: true }, root).catch(() => {});
    }
  }

  // 2. Providers, custom providers, OpenAI base URL, OpenAI Images, multi-key providers and plugin secrets.
  await migrateProvidersAndSecrets({
    binary,
    dataDirectory,
    piAgentDirectory,
    pluginSecrets,
    installedV3,
    pluginListOk,
    report,
    remember,
  });

  // 3. Config keys & Web Search keys (additive-only).
  const webSearch = await readJson(path.join(dataDirectory, "web-search-settings.json"));
  const externalMcpSettings = await readJson(path.join(dataDirectory, "external-mcp", "settings.json"));
  await migrateConfigAndSearchKeys({
    binary,
    dataDirectory,
    webSearch,
    externalMcpSettings,
    options,
    report,
    remember,
  });

  // 4. MCP servers (via `mcp-server list` / `mcp-server add`).
  await migrateMcpServers(binary, options.mcpServers ?? [], report, remember);

  // 5. Global Skills (from `<dataDirectory>/skill-library/skills/<name>/`).
  await migrateGlobalSkills(binary, dataDirectory, report);

  // 6. UI preferences & `omg.onboarding = "done"` into `<omgHome>/ui.json`.
  await migrateUiPreferences(binary, home, env, options.uiPrefs, report);

  // 7. Clean up global legacy `ohmygame-studio` MCP & Skill entries, then run `omg setup` if needed.
  const externalMcpActive = options.externalMcpEnabled ?? (externalMcpSettings?.enabled === true);
  await cleanupLegacyExternalAgents(binary, home, env, externalMcpActive, Boolean(options.stagedBinary), report);

  return { unmigratedPlugins, secrets: [...secretSet] };
}

async function migrateProvidersAndSecrets(ctx: {
  binary: string;
  dataDirectory: string;
  piAgentDirectory: string;
  pluginSecrets: { plugin: string; name: string; value: string }[];
  installedV3: Set<string>;
  pluginListOk: boolean;
  report: MoveOverReport;
  remember: (value: unknown) => void;
}): Promise<void> {
  const { binary, dataDirectory, piAgentDirectory, pluginSecrets, installedV3, pluginListOk, report, remember } = ctx;
  const providers = ((await omg(binary, ["provider", "list"]).catch(() => ({}) as Json)).providers ?? []) as {
    id: string;
    set: boolean;
    custom?: unknown;
    title: string;
  }[];

  const keys = new Map<string, string>();
  const offerKey = (id: string | undefined, value: unknown) => {
    remember(value);
    const trimmed = nonEmpty(value);
    if (id && trimmed && !keys.has(id) && providers.some((provider) => provider.id === id && !provider.set)) {
      keys.set(id, trimmed);
    }
  };

  const pluginConfigs = new Map<string, { plugin: string; key: string; value: string }>();
  const offerPluginConfig = (plugin: string, key: string, value: unknown) => {
    remember(value);
    const trimmed = nonEmpty(value);
    const id = `${plugin}.${key}`;
    if (trimmed && !pluginConfigs.has(id)) {
      pluginConfigs.set(id, { plugin, key, value: trimmed });
    }
  };

  // Pi's keys and custom providers (models.json, keys by the same name in auth.json).
  const auth = (await readJson(path.join(piAgentDirectory, "auth.json"))) ?? {};
  for (const [name, entry] of Object.entries(auth)) {
    remember(entry?.key);
    if (entry?.type === "api_key") offerKey(PI_PROVIDERS[name], entry.key);
  }

  const addedCustomTitles = new Set<string>(
    providers.filter((each) => each.custom).map((each) => each.title.toLowerCase()),
  );
  const custom = ((await readJson(path.join(piAgentDirectory, "models.json")))?.providers ?? {}) as Record<string, Json>;
  for (const [name, provider] of Object.entries(custom)) {
    const title = (typeof provider?.name === "string" && provider.name.trim() ? provider.name.trim() : name).slice(0, 60);
    if (!name.startsWith("custom-") || !CUSTOM_APIS.has(provider?.api) || typeof provider?.baseUrl !== "string") continue;
    if (addedCustomTitles.has(title.toLowerCase())) continue;
    const models = (Array.isArray(provider.models) ? provider.models : [])
      .map((model: Json) => model?.id)
      .filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0);
    const key = auth[name]?.type === "api_key" ? nonEmpty(auth[name].key) : undefined;
    remember(key);
    try {
      await omg(binary, ["provider", "add"], {
        name: title,
        url: provider.baseUrl,
        api: provider.api,
        ...(models.length ? { models } : {}),
        ...(key ? { key } : {}),
      });
      addedCustomTitles.add(title.toLowerCase());
      report.providers.push(title);
    } catch (cause) {
      report.failed.push(`${title}: ${errorMessage(cause)}`);
    }
  }

  // OpenAI custom base URL (`openai-endpoint.json`) -> `provider url openai`.
  const openaiEndpoint = await readJson(path.join(dataDirectory, "openai-endpoint.json"));
  const openaiBaseUrl = nonEmpty(openaiEndpoint?.baseUrl)?.replace(/\/+$/, "");
  if (openaiBaseUrl && openaiBaseUrl !== DEFAULT_OPENAI_BASE_URL && /^https?:\/\//.test(openaiBaseUrl)) {
    const currentUrl = await omg(binary, ["provider", "url", "openai"]).then(
      (data) => nonEmpty(data.url),
      () => "unknown",
    );
    if (!currentUrl) {
      await omg(binary, ["provider", "url"], { provider: "openai", url: openaiBaseUrl }).catch((cause: unknown) => {
        report.failed.push(`openai baseUrl: ${errorMessage(cause)}`);
      });
    }
  }

  // Legacy separate OpenAI Images connection (`openai-images.json`) -> custom `openai-images` provider.
  const openaiImages = await readJson(path.join(dataDirectory, "openai-images.json"));
  remember(openaiImages?.apiKey);
  if (
    openaiImages?.mode === "separate" &&
    typeof openaiImages.baseUrl === "string" &&
    /^https?:\/\//.test(openaiImages.baseUrl)
  ) {
    const title = "OpenAI Images";
    if (!addedCustomTitles.has(title.toLowerCase())) {
      const rawModels = Array.isArray(openaiImages.models) ? (openaiImages.models as Json[]) : [];
      const enabledModels = rawModels
        .filter((model) => model?.enabled !== false && nonEmpty(model?.id))
        .map((model) => (model.id as string).trim());
      const allModels = rawModels
        .filter((model) => nonEmpty(model?.id))
        .map((model) => (model.id as string).trim());
      const models = enabledModels.length ? enabledModels : allModels.length ? allModels : ["gpt-image-1"];
      const key = nonEmpty(openaiImages.apiKey);
      try {
        await omg(binary, ["provider", "add"], {
          name: title,
          url: openaiImages.baseUrl,
          api: "openai-images",
          models,
          ...(key ? { key } : {}),
        });
        addedCustomTitles.add(title.toLowerCase());
        report.providers.push(title);
      } catch (cause) {
        report.failed.push(`${title}: ${errorMessage(cause)}`);
      }
    }
  }

  // Plugin secrets (newest post-migration values first; plugin ID format is `publisher/name`).
  for (const secret of pluginSecrets) {
    remember(secret.value);
    const short = officialPluginShortName(secret.plugin);
    if (!short) continue;
    if (short === "seedance") {
      if (secret.name === "arkApiKey" || secret.name === "apiKey") offerKey("volcengine", secret.value);
      else if (secret.name === "byteplusApiKey") offerPluginConfig("volcengine", "byteplusKey", secret.value);
    } else if (short === "doubao-voice") {
      if (secret.name === "apiKey") offerPluginConfig("volcengine", "speechKey", secret.value);
    } else if (short === "minimax") {
      if (secret.name === "globalApiKey" || secret.name === "apiKey") offerKey("minimax", secret.value);
      else if (secret.name === "cnApiKey") offerPluginConfig("minimax", "chinaKey", secret.value);
    } else if (short === "sketchfab") {
      if (secret.name === "apiToken" || secret.name === "apiKey") offerPluginConfig("sketchfab", "apiToken", secret.value);
    } else if (secret.name === "apiKey") {
      offerKey(PLUGIN_PROVIDERS[short], secret.value);
    }
  }

  // Native legacy JSON provider files in `dataDirectory` (fallback when not already in pluginSecrets).
  for (const id of ["meshy", "tripo", "hyper3d", "elevenlabs"]) {
    offerKey(id, (await readJson(path.join(dataDirectory, `${id}.json`)))?.apiKey);
  }
  const seedance = await readJson(path.join(dataDirectory, "seedance.json"));
  offerKey("volcengine", seedance?.volcengineApiKey ?? seedance?.arkApiKey);
  offerPluginConfig("volcengine", "byteplusKey", seedance?.byteplusApiKey);

  const doubao = await readJson(path.join(dataDirectory, "doubao-voice.json"));
  remember(doubao?.apiKey);
  remember(doubao?.services?.["volcengine-tts"]);
  remember(doubao?.services?.["volcengine-seed-audio"]);
  offerPluginConfig(
    "volcengine",
    "speechKey",
    nonEmpty(doubao?.apiKey) ??
      nonEmpty(doubao?.services?.["volcengine-tts"]) ??
      nonEmpty(doubao?.services?.["volcengine-seed-audio"]),
  );

  const minimax = await readJson(path.join(dataDirectory, "minimax.json"));
  offerKey("minimax", minimax?.globalApiKey ?? minimax?.apiKey);
  offerPluginConfig("minimax", "chinaKey", minimax?.cnApiKey);

  // Persist provider keys.
  for (const [id, value] of keys) {
    try {
      await omg(binary, ["provider", "key"], { provider: id, value });
      report.keys.push(id);
    } catch (cause) {
      report.failed.push(`${id}: ${errorMessage(cause)}`);
    }
  }

  // Persist plugin config secrets (additive-only via `plugin config <plugin>` check first).
  const pluginConfigStates = new Map<string, Record<string, boolean> | undefined>();
  for (const { plugin, key, value } of pluginConfigs.values()) {
    if (plugin === "sketchfab" && pluginListOk && !installedV3.has("sketchfab")) continue;
    if (!pluginConfigStates.has(plugin)) {
      const state = await omg(binary, ["plugin", "config", plugin]).then(
        (data) => (data.keys && typeof data.keys === "object" ? (data.keys as Record<string, boolean>) : {}),
        (cause: unknown) => {
          if (plugin !== "sketchfab" || installedV3.has("sketchfab")) {
            report.failed.push(`${plugin}.${key}: ${errorMessage(cause)}`);
          }
          return undefined;
        },
      );
      pluginConfigStates.set(plugin, state);
    }
    const existing = pluginConfigStates.get(plugin);
    if (!existing || existing[key]) continue;
    try {
      await omg(binary, ["plugin", "config"], { plugin, key, value });
      existing[key] = true;
      report.keys.push(`${plugin}.${key}`);
    } catch (cause) {
      report.failed.push(`${plugin}.${key}: ${errorMessage(cause)}`);
    }
  }
}

async function migrateConfigAndSearchKeys(ctx: {
  binary: string;
  dataDirectory: string;
  webSearch: Json | undefined;
  externalMcpSettings: Json | undefined;
  options: MigrateSettingsOptions;
  report: MoveOverReport;
  remember: (value: unknown) => void;
}): Promise<void> {
  const { binary, dataDirectory, webSearch, externalMcpSettings, options, report, remember } = ctx;

  const setConfigIfUnset = async (key: string, value: string, label = key): Promise<boolean> => {
    const existing = await omg(binary, ["config", "get", key]).then(
      (data) => nonEmpty(data.value),
      (cause: unknown) => {
        report.failed.push(`${label}: ${errorMessage(cause)}`);
        return "unknown";
      },
    );
    if (existing) return false;
    try {
      await omg(binary, ["config", "set"], { key, value });
      return true;
    } catch (cause) {
      report.failed.push(`${label}: ${errorMessage(cause)}`);
      return false;
    }
  };

  // projects.folder
  if (!options.projectsFolderHandled) {
    const legacyFolder =
      nonEmpty(options.projectsFolder) ?? nonEmpty((await readJson(path.join(dataDirectory, "project-location.json")))?.location);
    if (legacyFolder) await setConfigIfUnset("projects.folder", legacyFolder);
  }

  // network.proxy & network.bypass
  const networkSettings = await readJson(path.join(dataDirectory, "network-settings.json"));
  const proxy =
    nonEmpty(options.proxy) ??
    (networkSettings?.mode === "manual" ? nonEmpty(networkSettings.proxyUrl) : undefined);
  for (const secret of proxyPasswords(proxy)) remember(secret);
  if (proxy) {
    if (await setConfigIfUnset("network.proxy", proxy, "proxy")) report.proxy = true;
  }

  const bypass = nonEmpty(options.proxyBypass) ?? nonEmpty(networkSettings?.noProxy);
  if (bypass && !/[\r\n;]/.test(bypass)) {
    await setConfigIfUnset("network.bypass", bypass);
  }

  // Web search config keys
  if (webSearch) {
    if (webSearch.enabled === false) await setConfigIfUnset("search.enabled", "off");
    if (typeof webSearch.provider === "string" && VALID_SEARCH_PROVIDERS.has(webSearch.provider)) {
      await setConfigIfUnset("search.provider", webSearch.provider);
    }
    if (webSearch.fallback === false) await setConfigIfUnset("search.fallback", "off");
    if (webSearch.custom && typeof webSearch.custom === "object") {
      const customName = nonEmpty(webSearch.custom.name);
      const customUrl = nonEmpty(webSearch.custom.endpoint);
      const customTool = nonEmpty(webSearch.custom.toolName);
      if (customName) await setConfigIfUnset("search.customName", customName);
      if (customUrl && /^https?:\/\/\S+$/.test(customUrl)) await setConfigIfUnset("search.customUrl", customUrl);
      if (customTool && VALID_CUSTOM_TOOL.test(customTool)) await setConfigIfUnset("search.customTool", customTool);
    }
  }

  // chat.instructions
  const instructions = nonEmpty((await readJson(path.join(dataDirectory, "agent-instructions.json")))?.text);
  if (instructions) {
    await setConfigIfUnset("chat.instructions", instructions.slice(0, 4000));
  }

  // chat.answerAfter
  const questionnaire = await readJson(path.join(dataDirectory, "questionnaire-settings.json"));
  if (typeof questionnaire?.delaySeconds === "number" && VALID_ANSWER_AFTER.has(questionnaire.delaySeconds)) {
    await setConfigIfUnset("chat.answerAfter", String(questionnaire.delaySeconds));
  }

  // files.historyDays
  const fileHistory = await readJson(path.join(dataDirectory, "file-history-settings.json"));
  if (typeof fileHistory?.autoClearDays === "number" && VALID_HISTORY_DAYS.has(fileHistory.autoClearDays)) {
    await setConfigIfUnset("files.historyDays", String(fileHistory.autoClearDays));
  }

  // mcp.server (only when explicitly disabled in legacy)
  const externalMcpDisabled =
    options.externalMcpEnabled !== undefined
      ? options.externalMcpEnabled === false
      : externalMcpSettings?.enabled === false;
  if (externalMcpDisabled) {
    await setConfigIfUnset("mcp.server", "off");
  }

  // power.keepAwake & update.auto from uiPrefs
  if (options.uiPrefs?.keepAwake === false) {
    await setConfigIfUnset("power.keepAwake", "off");
  }
  if (options.uiPrefs?.autoUpdate === true) {
    await setConfigIfUnset("update.auto", "on");
  }

  // Web search API keys
  const searchKeys: Array<["exa" | "parallel" | "custom", string]> = [];
  for (const [service, raw] of [
    ["exa", webSearch?.exaApiKey],
    ["parallel", webSearch?.parallelApiKey],
    ["custom", webSearch?.custom?.apiKey],
  ] as const) {
    remember(raw);
    const trimmed = nonEmpty(raw);
    if (trimmed) searchKeys.push([service, trimmed]);
  }
  if (searchKeys.length) {
    const existing = await omg(binary, ["search-key"]).then(
      (data) => (data.keys && typeof data.keys === "object" ? (data.keys as Record<string, boolean>) : {}),
      (cause: unknown) => {
        report.failed.push(`search-key: ${errorMessage(cause)}`);
        return undefined;
      },
    );
    if (existing) {
      for (const [service, value] of searchKeys) {
        if (existing[service]) continue;
        try {
          await omg(binary, ["search-key"], { service, value });
          report.keys.push(`search:${service}`);
        } catch (cause) {
          report.failed.push(`search ${service}: ${errorMessage(cause)}`);
        }
      }
    }
  }
}

async function migrateMcpServers(
  binary: string,
  servers: readonly MoveOverMcpServer[],
  report: MoveOverReport,
  remember: (value: unknown) => void,
): Promise<void> {
  // Always collect secrets from all legacy MCP servers for redaction, even if skipped.
  for (const server of servers) {
    for (const value of Object.values(server.env ?? {})) remember(value);
    for (const value of Object.values(server.headers ?? {})) {
      remember(value);
      const authToken = typeof value === "string" ? /^(?:bearer|basic)\s+(.+)$/i.exec(value.trim())?.[1] : undefined;
      if (authToken) remember(authToken);
    }
  }
  if (!servers.length) return;

  const existing = await omg(binary, ["mcp-server", "list"]).then(
    (data) => ((data.servers ?? []) as { name: string }[]).map((server) => server.name).filter((name): name is string => typeof name === "string"),
    (cause: unknown) => {
      report.failed.push(`mcp-server list: ${errorMessage(cause)}`);
      return undefined;
    },
  );
  if (!existing) return;

  for (const server of servers) {
    const name = sanitizeMcpName(server.name);
    if (!name || sameMcpName(name, "ohmygame")) continue;
    if (existing.some((taken) => sameMcpName(taken, name))) continue;

    const command = nonEmpty(server.command);
    const url = nonEmpty(server.url);
    let payload: Record<string, unknown> | undefined;
    if (command) {
      const envPairs = Object.entries(server.env ?? {})
        .filter(([key, value]) => VALID_ENV_NAME.test(key) && typeof value === "string")
        .map(([key, value]) => `${key}=${value}`);
      payload = {
        name,
        command: [command, ...(server.args ?? [])],
        ...(envPairs.length ? { env: envPairs } : {}),
        disabled: !server.enabled,
      };
    } else if (url) {
      const headerPairs = Object.entries(server.headers ?? {})
        .filter(([key, value]) => VALID_HEADER_NAME.test(key) && typeof value === "string")
        .map(([key, value]) => `${key}: ${value}`);
      payload = {
        name,
        url,
        ...(headerPairs.length ? { header: headerPairs } : {}),
        disabled: !server.enabled,
      };
    }
    if (!payload) continue;

    try {
      await omg(binary, ["mcp-server", "add"], payload);
      existing.push(name);
      report.mcpServers.push(name);
    } catch (cause) {
      report.failed.push(`${name}: ${errorMessage(cause)}`);
    }
  }
}

async function migrateGlobalSkills(
  binary: string,
  dataDirectory: string,
  report: MoveOverReport,
): Promise<void> {
  const skillsDir = path.join(dataDirectory, "skill-library", "skills");
  if (!existsSync(skillsDir)) return;
  const entries = await readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  const candidates = entries
    .filter((entry) => entry.name !== "ohmygame-studio" && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => ({ name: entry.name, folder: path.join(skillsDir, entry.name) }))
    .filter(({ folder }) => existsSync(path.join(folder, "SKILL.md")));
  if (!candidates.length) return;

  const existing = await omg(binary, ["skill", "list"]).then(
    (data) =>
      new Set(
        ((data.skills ?? []) as { name?: string; scope?: string }[])
          .filter((skill) => skill?.scope === "global" && typeof skill.name === "string")
          .map((skill) => skill.name!),
      ),
    (cause: unknown) => {
      report.failed.push(`skill list: ${errorMessage(cause)}`);
      return undefined;
    },
  );
  if (!existing) return;

  for (const { name, folder } of candidates) {
    if (existing.has(name)) continue;
    try {
      await omg(binary, ["skill", "add"], { source: folder });
      existing.add(name);
      report.skills.push(name);
    } catch (cause) {
      report.failed.push(`${name}: ${errorMessage(cause)}`);
    }
  }
}

async function migrateUiPreferences(
  binary: string,
  home: string,
  env: NodeJS.ProcessEnv,
  uiPrefs: MoveOverUiPrefs | undefined,
  report: MoveOverReport,
): Promise<void> {
  const statusHome = nonEmpty(env.OMG_HOME) ? undefined : nonEmpty((await omgStatus(binary)).home);
  const omgHome = nonEmpty(env.OMG_HOME) ?? statusHome ?? path.join(home, ".ohmygame");
  const uiFile = path.join(omgHome, "ui.json");

  const existingValues: Record<string, string> = {};
  let existed = false;
  try {
    const raw = await readFile(uiFile, "utf8");
    existed = true;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).version !== 1 ||
      !(parsed as Record<string, unknown>).values ||
      typeof (parsed as Record<string, unknown>).values !== "object" ||
      Array.isArray((parsed as Record<string, unknown>).values)
    ) {
      // Never overwrite a corrupt or newer-version ui.json.
      return;
    }
    const rawValues = (parsed as { values: Record<string, unknown> }).values;
    for (const [key, value] of Object.entries(rawValues)) {
      if (typeof value === "string") existingValues[key] = value;
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
      // Unreadable or invalid JSON: never overwrite.
      return;
    }
  }

  const next: Record<string, string> = { ...existingValues };
  let changed = !existed;
  const setMissing = (key: string, value: string | undefined) => {
    if (value !== undefined && !Object.hasOwn(next, key)) {
      next[key] = value;
      changed = true;
    }
  };

  if (uiPrefs) {
    setMissing("omg.language", nonEmpty(uiPrefs.language));
    setMissing("omg.appearance", nonEmpty(uiPrefs.appearance));
    setMissing("omg.palette", nonEmpty(uiPrefs.palette));
    setMissing("omg.chatFont", nonEmpty(uiPrefs.chatFont));
    setMissing("omg.openTo", nonEmpty(uiPrefs.openTo));
    setMissing("omg.sendKey", nonEmpty(uiPrefs.sendKey));
    if (typeof uiPrefs.runNotifications === "boolean") {
      setMissing("omg.runNotifications", uiPrefs.runNotifications ? "on" : "off");
    }
    if (typeof uiPrefs.runSound === "boolean") {
      setMissing("omg.runSound", uiPrefs.runSound ? "on" : "off");
    }
  }
  setMissing("omg.onboarding", "done");
  // Beta 6's pages take the engine's choices only once it holds them (`omg.choicesMoved`); without it a new window's
  // empty storage wins over these, and first-run setup shows.
  setMissing("omg.choicesMoved", "1");

  if (!changed) return;
  try {
    await writeAtomicText(uiFile, `${JSON.stringify({ version: 1, values: next }, null, 2)}\n`);
  } catch (cause) {
    report.failed.push(`ui preferences: ${errorMessage(cause)}`);
  }
}

function referencesLegacyOhMyGameMcp(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  const candidates: string[] = [];
  if (typeof record.command === "string") candidates.push(record.command);
  if (Array.isArray(record.args)) {
    for (const arg of record.args) {
      if (typeof arg === "string") candidates.push(arg);
    }
  }
  if (typeof record.url === "string") candidates.push(record.url);
  return candidates.some((part) => part.includes("ohmygame-mcp"));
}

async function cleanClaudeJson(file: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const root = parsed as Record<string, unknown>;
  const servers = root.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return false;
  const map = servers as Record<string, unknown>;
  if (!Object.hasOwn(map, "ohmygame-studio") || !referencesLegacyOhMyGameMcp(map["ohmygame-studio"])) {
    return false;
  }
  delete map["ohmygame-studio"];
  await writeAtomicText(file, `${JSON.stringify(root, null, 2)}\n`);
  return true;
}

const TOML_SECTION_HEADER = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
const CODEX_LEGACY_TABLE = /^mcp_servers\.(?:"ohmygame-studio"|'ohmygame-studio'|ohmygame-studio)$/;
const CODEX_LEGACY_SUBTABLE = /^mcp_servers\.(?:"ohmygame-studio"|'ohmygame-studio'|ohmygame-studio)\..+$/;

async function cleanCodexConfigToml(file: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return false;
  }
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);

  interface Section {
    header?: string;
    lines: string[];
  }
  const sections: Section[] = [{ lines: [] }];
  for (const line of lines) {
    const match = TOML_SECTION_HEADER.exec(line);
    if (match) {
      sections.push({ header: match[1]!.trim(), lines: [line] });
    } else {
      sections[sections.length - 1]!.lines.push(line);
    }
  }

  const hasLegacyMain = sections.some(
    (section) =>
      section.header !== undefined &&
      CODEX_LEGACY_TABLE.test(section.header) &&
      section.lines.some((line) => !line.trimStart().startsWith("#") && line.includes("ohmygame-mcp")),
  );
  if (!hasLegacyMain) return false;

  const kept = sections.filter(
    (section) =>
      section.header === undefined ||
      (!CODEX_LEGACY_TABLE.test(section.header) && !CODEX_LEGACY_SUBTABLE.test(section.header)),
  );
  const next = kept
    .flatMap((section) => section.lines)
    .join(eol)
    .replace(/(?:\r?\n){3,}/g, `${eol}${eol}`);
  const output = next.trim() ? `${next.trimEnd()}${eol}` : "";
  await writeAtomicText(file, output);
  return true;
}

async function cleanLegacySkillFolder(folder: string): Promise<boolean> {
  const info = await lstat(folder).catch(() => undefined);
  if (!info) return false;
  const skillFile = path.join(folder, "SKILL.md");
  const content = await readFile(skillFile, "utf8").catch(() => undefined);
  if (!content) return false;
  const lower = content.toLowerCase();
  if (!lower.includes("ohmygame-studio") && !lower.includes("ohmygame")) return false;
  await rm(folder, { recursive: true, force: true });
  return true;
}

async function cleanupLegacyExternalAgents(
  binary: string,
  home: string,
  env: NodeJS.ProcessEnv,
  externalMcpActive: boolean,
  stagedBinary: boolean,
  report: MoveOverReport,
): Promise<void> {
  let cleanedClaude = false;
  let cleanedCodex = false;
  let cleanedAgentsSkill = false;

  try {
    if (await cleanClaudeJson(path.join(home, ".claude.json"))) cleanedClaude = true;
  } catch (cause) {
    report.failed.push(`cleanup ~/.claude.json: ${errorMessage(cause)}`);
  }

  const codexHome = env.CODEX_HOME?.trim() || path.join(home, ".codex");
  const codexConfig = path.join(codexHome, "config.toml");
  const codexLabel = env.CODEX_HOME?.trim() ? codexConfig : "~/.codex/config.toml";
  try {
    if (await cleanCodexConfigToml(codexConfig)) cleanedCodex = true;
  } catch (cause) {
    report.failed.push(`cleanup ${codexLabel}: ${errorMessage(cause)}`);
  }

  const claudeSkillFolder = path.join(home, ".claude", "skills", "ohmygame-studio");
  try {
    if (await cleanLegacySkillFolder(claudeSkillFolder)) cleanedClaude = true;
  } catch (cause) {
    report.failed.push(`cleanup ${path.basename(claudeSkillFolder)}: ${errorMessage(cause)}`);
  }

  const agentsSkillFolder = path.join(home, ".agents", "skills", "ohmygame-studio");
  try {
    if (await cleanLegacySkillFolder(agentsSkillFolder)) cleanedAgentsSkill = true;
  } catch (cause) {
    report.failed.push(`cleanup ${path.basename(agentsSkillFolder)}: ${errorMessage(cause)}`);
  }

  const setupTargets: string[] = [];
  if (cleanedClaude) setupTargets.push("claude");
  if (cleanedCodex) setupTargets.push("codex");
  if (setupTargets.length === 0 && (cleanedAgentsSkill || externalMcpActive)) {
    setupTargets.push("auto");
  }

  if (setupTargets.length > 0) {
    if (stagedBinary) {
      report.pendingSetup = setupTargets;
    } else {
      for (const target of setupTargets) {
        try {
          await omgSetup(binary, target === "auto" ? undefined : target);
        } catch (cause) {
          report.failed.push(`setup${target === "auto" ? "" : ` ${target}`}: ${errorMessage(cause)}`);
        }
      }
    }
  }
}
