// compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-03-07. Two series and 90 days after the first release; the date moves to 90 days after it really ships, with import-app.ts.
// `omg import`'s settings: the OhMyGame app's keys, custom providers and proxy, into Next's own stores. Reads the
// app's files as of beta.9: pi-agent/auth.json and models.json (Pi's), data/meshy.json and tripo.json,
// data/plugin-configuration.json with its key file (AES-256-GCM: iv, tag, data), data/network-settings.json. Only
// what Next doesn't have yet is written; the app's folder is only read. Values never leave this file's functions.
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.ts";
import { CUSTOM_APIS, type CustomApi, type CustomProvider, customId, readCustom, saveCustom } from "../providers/custom.ts";
import { shownProxy } from "../core/network.ts";
import { PROVIDERS, providerKeys, sharedProvider } from "../providers/module.ts";

export interface SettingsPlan {
  /** Providers whose key comes over, by Next's id and title. */
  keys: { id: string; title: string }[];
  /** Custom providers that come over, by name. */
  custom: string[];
  /** The proxy the app was set to, when Next has none. */
  proxy?: string;
  /** What stays behind: sign-ins (by the app's provider name) and keys for providers Next doesn't know. */
  left: string[];
}

interface Found {
  keys: Map<string, string>;
  custom: { provider: CustomProvider; key?: string }[];
  proxy?: string;
  left: string[];
}

const readJson = (file: string): Record<string, any> | undefined => {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
  } catch {
    return undefined;
  }
};

/** Pi's sign-ins Next has no provider for, by Pi's name. */
const SIGN_INS: Record<string, string> = { "github-copilot": "GitHub Copilot", "openai-codex": "ChatGPT" };

/** A plugin credential the app encrypted with its key file. */
function decrypt(key: Buffer, value: string): string | undefined {
  try {
    const data = Buffer.from(value, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/** What the app has that Next could take; `home`'s own keys, custom providers and proxy win over it. */
function find(appFolder: string, home: string, config: Config): Found {
  const have = providerKeys(home).read();
  const found: Found = { keys: new Map(), custom: [], left: [] };
  const offer = (id: string, value: unknown) => {
    if (typeof value === "string" && value.trim() && !have[id] && !found.keys.has(id)) found.keys.set(id, value.trim());
  };

  // Pi's: custom providers in models.json (their keys by the same id in auth.json), other keys by Pi's provider name.
  const auth = readJson(path.join(appFolder, "pi-agent", "auth.json")) ?? {};
  const models = (readJson(path.join(appFolder, "pi-agent", "models.json"))?.providers ?? {}) as Record<string, Record<string, any>>;
  const mine = readCustom(home);
  const taken = new Set([...mine.map((provider) => provider.id), ...PROVIDERS.map((provider) => provider.id)]);
  for (const [name, custom] of Object.entries(models)) {
    if (!name.startsWith("custom-")) continue;
    const api = custom.api as CustomApi;
    const title = typeof custom.name === "string" && custom.name.trim() ? custom.name.trim() : name;
    if (!CUSTOM_APIS.includes(api) || typeof custom.baseUrl !== "string" || mine.some((provider) => provider.name === title)) continue;
    const id = customId(title, (candidate) => taken.has(candidate));
    taken.add(id);
    const ids = (Array.isArray(custom.models) ? custom.models : []).map((model: { id?: unknown }) => model?.id).filter((model: unknown): model is string => typeof model === "string");
    const entry = auth[name];
    found.custom.push({ provider: { id, name: title, url: custom.baseUrl, api, models: ids }, ...(entry?.type === "api_key" && typeof entry.key === "string" ? { key: entry.key } : {}) });
  }
  for (const [name, entry] of Object.entries(auth)) {
    if (name.startsWith("custom-")) continue;
    const provider = PROVIDERS.find((candidate) => candidate.pi?.provider === name);
    if (entry?.type === "api_key" && provider) offer(provider.id, entry.key);
    else found.left.push(entry?.type === "oauth" ? `the ${provider?.title ?? SIGN_INS[name] ?? name} sign-in` : name);
  }

  // Keys the app kept in files of their own.
  for (const id of ["meshy", "tripo"]) offer(id, readJson(path.join(appFolder, "data", `${id}.json`))?.apiKey);
  if (readJson(path.join(appFolder, "data", "doubao-voice.json"))?.apiKey) found.left.push("the Doubao speech key");

  // Plugins' keys: Next takes the ones that are a provider's (fal's apiKey is fal's key).
  const configuration = readJson(path.join(appFolder, "data", "plugin-configuration.json"));
  let secret: Buffer | undefined;
  try {
    secret = readFileSync(path.join(appFolder, "data", "plugin-credentials.key"));
  } catch {
    // No plugin keys.
  }
  for (const [plugin, stored] of Object.entries((configuration?.plugins ?? {}) as Record<string, { secretRefs?: Record<string, string> }>)) {
    for (const [name, ref] of Object.entries(stored.secretRefs ?? {})) {
      const provider = sharedProvider(plugin.slice(plugin.indexOf(":") + 1), name);
      const encrypted = configuration?.credentials?.[ref];
      if (!provider) found.left.push(`the ${plugin} plugin's ${name}`);
      else if (secret && typeof encrypted === "string") offer(provider.id, decrypt(secret, encrypted));
    }
  }

  const network = readJson(path.join(appFolder, "data", "network-settings.json"));
  if (network?.mode === "manual" && typeof network.proxyUrl === "string" && network.proxyUrl.trim() && !config.get("network.proxy").value) found.proxy = network.proxyUrl.trim();
  return found;
}

const toPlan = (found: Found): SettingsPlan => ({
  keys: [...found.keys.keys()].map((id) => ({ id, title: PROVIDERS.find((provider) => provider.id === id)?.title ?? id })),
  custom: found.custom.map(({ provider }) => provider.name),
  ...(found.proxy ? { proxy: shownProxy(found.proxy) } : {}),
  left: found.left,
});

/** What importing the app's settings would bring, without any value. */
export const planSettings = (appFolder: string, home: string, config: Config): SettingsPlan => toPlan(find(appFolder, home, config));

/** Brings them over: keys and custom providers Next doesn't have, and the proxy when Next has none. Keys go through
 * `setKey` (`omg provider key`, which also installs a media provider's plugin). */
export async function importSettings(appFolder: string, home: string, config: Config, setKey: (id: string, key: string) => Promise<unknown>): Promise<SettingsPlan> {
  const found = find(appFolder, home, config);
  if (found.custom.length) saveCustom(home, [...readCustom(home), ...found.custom.map(({ provider }) => provider)]);
  for (const { provider, key } of found.custom) if (key) await setKey(provider.id, key);
  for (const [id, key] of found.keys) await setKey(id, key);
  if (found.proxy) config.set("network.proxy", found.proxy);
  return toPlan(found);
}

/** The plan's lines for `omg import`'s preview and result, but for what stays behind (`describeLeft`). */
export function describeSettings(plan: SettingsPlan, done: boolean): string[] {
  const lines: string[] = [];
  const verb = done ? "Brought over" : "Bring over";
  if (plan.keys.length) lines.push(`${verb} the keys for ${plan.keys.map((key) => key.title).join(", ")}.`);
  if (plan.custom.length) lines.push(`${verb} ${plan.custom.length === 1 ? "the custom provider" : "the custom providers"} ${plan.custom.join(", ")}.`);
  if (plan.proxy) lines.push(`Set the proxy to ${plan.proxy}, as in the app.`);
  return lines;
}

/** What stays behind: the OhMyGame sign-in, and the settings Next can't take. */
export const describeLeft = (plan: SettingsPlan) =>
  `Left behind: the OhMyGame sign-in (sign in again with omg account login)${plan.left.length ? `, and ${plan.left.join(", ")} (sign in or add them again in Settings)` : ""}.`;

/** How many things importing would bring. */
export const settingsCount = (plan: SettingsPlan) => plan.keys.length + plan.custom.length + (plan.proxy ? 1 : 0);
