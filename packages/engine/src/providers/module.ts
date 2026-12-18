// Providers: the companies whose keys give OhMyGame its models. A language model's key goes to Pi (through its
// environment, never into its files); a media one's to the plugin that speaks that company's API, installed when the
// key is first given. A company with both (OpenAI: Pi's chats and GPT Image) keeps one key for the two.
import path from "node:path";
import { Type } from "typebox";
import { type CallContext, defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import type { EngineModule } from "../core/module.ts";
import { bundledPlugins } from "../plugins/bundled.ts";
import { type Words, wordsIn } from "../plugins/manifest.ts";
import { Secret } from "../core/secrets.ts";
import { parseStored, refuseUnreadable, stringsOf } from "../core/stored.ts";
import { refreshPiCatalog } from "../chat/pi.ts";
import {
  type BuiltInExtraModels,
  CUSTOM_APIS,
  CUSTOM_AUTH_MODES,
  CUSTOM_IMAGE_ASPECT_RATIOS,
  CUSTOM_IMAGE_PROTOCOLS,
  CUSTOM_IMAGE_RESOLUTIONS,
  CUSTOM_LANGUAGE_APIS,
  CUSTOM_PRESETS,
  CUSTOM_THINKING_FORMATS,
  CUSTOM_THINKING_LEVELS,
  CUSTOM_VIDEO_ASPECT_RATIOS,
  CUSTOM_VIDEO_PROTOCOLS,
  CUSTOM_VIDEO_RESOLUTIONS,
  type CustomAuthMode,
  type CustomLanguageApi,
  type CustomModelConfig,
  type CustomPreset,
  type CustomProvider,
  cleanBaseUrl,
  cleanModelConfig,
  customId,
  discoverModels,
  effectiveUsages,
  isImageApi,
  keyVariable,
  lookupModelsDev,
  mergeModelConfigs,
  normalizeUserBaseUrl,
  OHMYGAME_PROVIDER,
  piProvider,
  piProviderHasModels,
  providerImageModels,
  providerKinds,
  providerLanguageModels,
  providerVideoModels,
  pruneDiscoveredModels,
  pruneModelConfigs,
  readCustom,
  readDisabledProviders,
  readPiModels,
  readProvidersState,
  sameOrigin,
  saveProvidersState,
} from "./custom.ts";
import { customImageEntry, customVideoEntry } from "./custom-media.ts";

export const PROVIDER_KINDS = ["language", "image", "video", "audio", "3d"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export interface ProviderSpec {
  id: string;
  title: string;
  kinds: ProviderKind[];
  /** Where people make a key. */
  keyUrl: string;
  /** Pi's provider, key env var, wire API, and default Base URL for model discovery and extra models. */
  pi?: { provider: string; env: string; api: CustomLanguageApi; defaultUrl: string };
  /** The plugin that makes its media, and which of its secrets is this key. */
  plugin?: { name: string; secret: string; kinds: ProviderKind[] };
}

/** The list Settings shows, in its order: the ones most people have first. */
export const PROVIDERS: ProviderSpec[] = [
  { id: "openai", title: "OpenAI", kinds: ["language", "image"], keyUrl: "https://platform.openai.com/api-keys", pi: { provider: "openai", env: "OPENAI_API_KEY", api: "openai-responses", defaultUrl: "https://api.openai.com/v1" }, plugin: { name: "openai", secret: "apiKey", kinds: ["image"] } },
  { id: "anthropic", title: "Anthropic", kinds: ["language"], keyUrl: "https://console.anthropic.com/settings/keys", pi: { provider: "anthropic", env: "ANTHROPIC_API_KEY", api: "anthropic-messages", defaultUrl: "https://api.anthropic.com/v1" } },
  { id: "google", title: "Google Gemini", kinds: ["language", "image"], keyUrl: "https://aistudio.google.com/apikey", pi: { provider: "google", env: "GEMINI_API_KEY", api: "google-generative-ai", defaultUrl: "https://generativelanguage.googleapis.com/v1beta" }, plugin: { name: "gemini", secret: "apiKey", kinds: ["image"] } },
  { id: "openrouter", title: "OpenRouter", kinds: ["language", "image", "video"], keyUrl: "https://openrouter.ai/settings/keys", pi: { provider: "openrouter", env: "OPENROUTER_API_KEY", api: "openai-completions", defaultUrl: "https://openrouter.ai/api/v1" }, plugin: { name: "openrouter", secret: "apiKey", kinds: ["image", "video"] } },
  { id: "deepseek", title: "DeepSeek", kinds: ["language"], keyUrl: "https://platform.deepseek.com/api_keys", pi: { provider: "deepseek", env: "DEEPSEEK_API_KEY", api: "openai-completions", defaultUrl: "https://api.deepseek.com/v1" } },
  { id: "fal", title: "fal", kinds: ["image", "video", "audio", "3d"], keyUrl: "https://fal.ai/dashboard/keys", plugin: { name: "fal", secret: "apiKey", kinds: ["image", "video", "audio", "3d"] } },
  { id: "volcengine", title: "Volcengine Ark", kinds: ["image", "video", "audio"], keyUrl: "https://console.volcengine.com/ark", plugin: { name: "volcengine", secret: "apiKey", kinds: ["image", "video", "audio"] } },
  { id: "minimax", title: "MiniMax", kinds: ["language", "video"], keyUrl: "https://platform.minimax.io", pi: { provider: "minimax", env: "MINIMAX_API_KEY", api: "openai-completions", defaultUrl: "https://api.minimax.io/v1" }, plugin: { name: "minimax", secret: "apiKey", kinds: ["video"] } },
  { id: "elevenlabs", title: "ElevenLabs", kinds: ["audio"], keyUrl: "https://elevenlabs.io/app/settings/api-keys", plugin: { name: "elevenlabs", secret: "apiKey", kinds: ["audio"] } },
  { id: "fish-audio", title: "Fish Audio", kinds: ["audio"], keyUrl: "https://fish.audio/app/api-keys", plugin: { name: "fish-audio", secret: "apiKey", kinds: ["audio"] } },
  { id: "meshy", title: "Meshy", kinds: ["3d"], keyUrl: "https://www.meshy.ai/settings/api", plugin: { name: "meshy", secret: "apiKey", kinds: ["3d"] } },
  { id: "tripo", title: "Tripo", kinds: ["3d"], keyUrl: "https://platform.tripo3d.ai/api-keys", plugin: { name: "tripo", secret: "apiKey", kinds: ["3d"] } },
  { id: "hyper3d", title: "Hyper3D Rodin", kinds: ["3d"], keyUrl: "https://hyper3d.ai/api-dashboard", plugin: { name: "hyper3d", secret: "apiKey", kinds: ["3d"] } },
  { id: "xai", title: "xAI", kinds: ["language"], keyUrl: "https://console.x.ai", pi: { provider: "xai", env: "XAI_API_KEY", api: "openai-responses", defaultUrl: "https://api.x.ai/v1" } },
  { id: "mistral", title: "Mistral", kinds: ["language"], keyUrl: "https://console.mistral.ai/api-keys", pi: { provider: "mistral", env: "MISTRAL_API_KEY", api: "openai-completions", defaultUrl: "https://api.mistral.ai/v1" } },
  { id: "groq", title: "Groq", kinds: ["language"], keyUrl: "https://console.groq.com/keys", pi: { provider: "groq", env: "GROQ_API_KEY", api: "openai-completions", defaultUrl: "https://api.groq.com/openai/v1" } },
  { id: "moonshot", title: "Moonshot AI (Kimi)", kinds: ["language"], keyUrl: "https://platform.moonshot.ai/console/api-keys", pi: { provider: "moonshotai", env: "MOONSHOT_API_KEY", api: "openai-completions", defaultUrl: "https://api.moonshot.ai/v1" } },
  // Keys from these companies' platforms in China work only there: Pi has each region as a provider of its own.
  { id: "minimax-cn", title: "MiniMax (China)", kinds: ["language"], keyUrl: "https://platform.minimaxi.com", pi: { provider: "minimax-cn", env: "MINIMAX_CN_API_KEY", api: "openai-completions", defaultUrl: "https://api.minimaxi.com/v1" } },
  { id: "zhipu", title: "Zhipu (GLM Coding Plan)", kinds: ["language"], keyUrl: "https://open.bigmodel.cn/usercenter/apikeys", pi: { provider: "zai-coding-cn", env: "ZAI_CODING_CN_API_KEY", api: "openai-completions", defaultUrl: "https://open.bigmodel.cn/api/coding/paas/v4" } },
  { id: "zai", title: "Z.ai (GLM Coding Plan)", kinds: ["language"], keyUrl: "https://z.ai/manage-apikey/apikey-list", pi: { provider: "zai", env: "ZAI_API_KEY", api: "openai-completions", defaultUrl: "https://api.z.ai/api/coding/paas/v4" } },
];

/** The provider whose key a plugin's secret is, when it is one. */
export function sharedProvider(plugin: string, secret: string): ProviderSpec | undefined {
  return PROVIDERS.find((provider) => provider.plugin?.name === plugin && provider.plugin.secret === secret);
}

/** One engine home's provider keys, kept like the sign-in; tells its listeners when one changes. */
export class ProviderKeys {
  readonly #home: string;
  readonly #secret: Secret;
  readonly #listeners = new Set<(id: string) => void>();

  constructor(home: string) {
    this.#home = home;
    this.#secret = new Secret(home, "provider-keys.json", "provider keys");
  }

  get keptIn(): string {
    return this.#secret.keptIn;
  }

  read(): Record<string, string> {
    return parseStored(this.#secret.read(), {}, stringsOf).value;
  }

  get(id: string): string | undefined {
    return this.read()[id] || undefined;
  }

  /** An empty value clears it. */
  set(id: string, value: string): void {
    const stored = parseStored(this.#secret.read({ strict: true }), {}, stringsOf);
    refuseUnreadable(stored, `The provider keys (in ${this.keptIn})`);
    const all = { ...stored.value };
    if (value) all[id] = value;
    else delete all[id];
    if (Object.keys(all).length) this.#secret.write(JSON.stringify(all));
    else this.#secret.delete();
    this.changed(id);
  }

  /** Tells the listeners a provider changed (a key, or a custom provider's models). */
  changed(id: string): void {
    for (const listener of this.#listeners) listener(id);
  }

  onChange(listener: (id: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The variables Pi reads its keys from, for the enabled language model providers that have one; disabled built-in providers clear any inherited key; custom ones without a key get a stand-in, which Pi needs to offer their models. */
  env(): Record<string, string> {
    const keys = this.read();
    const disabled = readDisabledProviders(this.#home);
    return Object.fromEntries([
      ...PROVIDERS.flatMap((provider) =>
        provider.pi ? (disabled.has(provider.id) ? [[provider.pi.env, ""]] : keys[provider.id] ? [[provider.pi.env, keys[provider.id]!]] : []) : [],
      ),
      ...readCustom(this.#home).flatMap((provider) => (!providerLanguageModels(provider).length || disabled.has(provider.id) ? [] : [[keyVariable(provider.id), keys[provider.id] ?? "none"]])),
    ]);
  }
}

const byHome = new Map<string, ProviderKeys>();

/** The one `ProviderKeys` of `home`, shared by the modules and drivers of an engine. */
export function providerKeys(home: string): ProviderKeys {
  const resolved = path.resolve(home);
  let keys = byHome.get(resolved);
  if (!keys) byHome.set(resolved, (keys = new ProviderKeys(resolved)));
  return keys;
}

/** Whether Pi has a key for some enabled language model: one given here, one in the engine's own environment, a custom provider, or OhMyGame's models for the account signed in. */
export function piHasKey(home: string): boolean {
  const keys = providerKeys(home).read();
  const disabled = readDisabledProviders(home);
  return (
    PROVIDERS.some((provider) => provider.pi && !disabled.has(provider.id) && (keys[provider.id] || process.env[provider.pi.env])) ||
    readCustom(home).some((provider) => providerLanguageModels(provider).length > 0 && !disabled.has(provider.id)) ||
    (!disabled.has(OHMYGAME_PROVIDER) && piProviderHasModels(home, OHMYGAME_PROVIDER)) ||
    piHasOwnModels(home, disabled)
  );
}

/** Whether Pi's models.json has a non-built-in provider with models of its own (written there by hand): a model Pi can chat with. */
function piHasOwnModels(home: string, disabled: ReadonlySet<string>): boolean {
  try {
    const builtInPi = new Set([...PROVIDERS.flatMap((provider) => (provider.pi ? [provider.pi.provider] : [])), OHMYGAME_PROVIDER]);
    return Object.entries(readPiModels(home).providers ?? {}).some(
      ([id, provider]) => !builtInPi.has(id) && !disabled.has(id) && Array.isArray((provider as { models?: unknown }).models) && (provider as { models: unknown[] }).models.length > 0,
    );
  } catch {
    return false;
  }
}

/** A provider as `omg provider list` lists it. */
interface Listed {
  id: string;
  title: string;
  kinds: ProviderKind[];
  keyUrl?: string;
  set: boolean;
  /** False when the person temporarily disabled this provider while keeping its key and models. */
  enabled: boolean;
  /** Custom Base URL override for a built-in Pi language provider. */
  baseUrl?: string;
  /** Built-in Pi language provider's official default Base URL. */
  defaultBaseUrl?: string;
  /** True when a built-in provider supports a custom Base URL override. */
  canBaseUrl?: boolean;
  /** Pi's provider, whose models (`<pi>/<model>`) are this one's language models. */
  pi?: string;
  /** Default wire API for a built-in Pi language provider. */
  piApi?: CustomLanguageApi;
  /** User-added extra models for a built-in Pi language provider. */
  extraModels?: BuiltInExtraModels;
  plugin?: string;
  pluginKey?: string;
  /** Added by an installed plugin that makes media, not one of OhMyGame's: its name in the plugin's own words. */
  displayName?: Words;
  custom?: {
    url: string;
    api: string;
    auth?: CustomAuthMode;
    preset?: CustomPreset;
    models: string[];
    discoveredModels?: string[];
    modelConfigs?: Record<string, CustomModelConfig>;
  };
}

/** An installed plugin as `plugin list` lists it, for the model services plugins add. */
interface InstalledPlugin {
  name: string;
  displayName?: Words;
  provides?: ProviderKind[];
  keys: Record<string, boolean>;
}

/** Model owner prefixes (provider ids plus mapped Pi or plugin names) for all currently disabled providers. */
export function disabledProviderOwners(home: string, map: "pi" | "plugin"): Set<string> {
  const disabled = readDisabledProviders(home);
  return new Set([
    ...disabled,
    ...PROVIDERS.flatMap((provider) => {
      if (!disabled.has(provider.id)) return [];
      const mapped = map === "pi" ? provider.pi?.provider : provider.plugin?.name;
      return mapped ? [mapped] : [];
    }),
  ]);
}

function buildCustomProvider(provider: CustomProvider): CustomProvider {
  return {
    id: provider.id,
    name: provider.name,
    url: provider.url,
    api: provider.api,
    ...(provider.auth ? { auth: provider.auth } : {}),
    ...(provider.preset ? { preset: provider.preset } : {}),
    models: provider.models,
    ...(provider.discoveredModels?.length ? { discoveredModels: provider.discoveredModels } : {}),
    ...(provider.modelConfigs && Object.keys(provider.modelConfigs).length ? { modelConfigs: provider.modelConfigs } : {}),
  };
}

/** Maps only built-in Pi providers that have an active OhMyGame-managed Base URL override. */
function piUrlMap(urls: Record<string, string>, disabled: Set<string>): Record<string, string> {
  const mapped: Record<string, string> = {};
  for (const provider of PROVIDERS) {
    if (!provider.pi) continue;
    const url = urls[provider.id];
    if (url && !disabled.has(provider.id)) mapped[provider.pi.provider] = url;
  }
  return mapped;
}

/** Maps built-in Pi providers that have active user-added extra models. */
function piExtraMap(
  extraModels: Record<string, BuiltInExtraModels>,
  disabled: Set<string>,
): Record<string, { api: CustomLanguageApi; models: string[]; modelConfigs?: Record<string, CustomModelConfig> }> {
  const mapped: Record<string, { api: CustomLanguageApi; models: string[]; modelConfigs?: Record<string, CustomModelConfig> }> = {};
  for (const provider of PROVIDERS) {
    if (!provider.pi || disabled.has(provider.id)) continue;
    const entry = extraModels[provider.id];
    if (entry?.models.length) mapped[provider.pi.provider] = { api: provider.pi.api, models: entry.models, modelConfigs: entry.modelConfigs };
  }
  return mapped;
}

function pruneHiddenModels(hidden: string[], provider: string, models: string[]): string[] {
  const prefix = `${provider}/`;
  const kept = new Set(models);
  return hidden.filter((id) => !id.startsWith(prefix) || kept.has(id.slice(prefix.length)));
}

function replaceHiddenModels(hidden: string[], provider: string, models: string[], nextHiddenIds: string[]): string[] {
  const prefix = `${provider}/`;
  const allowed = new Set(models);
  const kept = hidden.filter((id) => !id.startsWith(prefix));
  const added = [...new Set(nextHiddenIds.map((id) => id.trim()).filter((id) => id && allowed.has(id)))].map((id) => `${prefix}${id}`);
  return [...kept, ...added];
}

const LanguageApiSchema = Type.Union(CUSTOM_LANGUAGE_APIS.map((api) => Type.Literal(api)));
const ImageUsageSchema = Type.Object({
  protocol: Type.Union(CUSTOM_IMAGE_PROTOCOLS.map((protocol) => Type.Literal(protocol))),
  baseUrl: Type.Optional(Type.String({ pattern: "^https?://" })),
  aspectRatios: Type.Optional(Type.Array(Type.Union(CUSTOM_IMAGE_ASPECT_RATIOS.map((ratio) => Type.Literal(ratio))))),
  resolutions: Type.Optional(Type.Array(Type.Union(CUSTOM_IMAGE_RESOLUTIONS.map((res) => Type.Literal(res))))),
  maxReferenceImages: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })),
});
const VideoUsageSchema = Type.Object({
  protocol: Type.Union(CUSTOM_VIDEO_PROTOCOLS.map((protocol) => Type.Literal(protocol))),
  baseUrl: Type.Optional(Type.String({ pattern: "^https?://" })),
  aspectRatios: Type.Optional(Type.Array(Type.Union(CUSTOM_VIDEO_ASPECT_RATIOS.map((ratio) => Type.Literal(ratio))))),
  resolutions: Type.Optional(Type.Array(Type.Union(CUSTOM_VIDEO_RESOLUTIONS.map((res) => Type.Literal(res))))),
  durations: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 60 }))),
  maxReferenceImages: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })),
  referenceMode: Type.Optional(Type.Union([Type.Literal("frame"), Type.Literal("reference")])),
});
const CustomModelUsagesSchema = Type.Object({
  language: Type.Optional(Type.Literal(true)),
  image: Type.Optional(ImageUsageSchema),
  video: Type.Optional(VideoUsageSchema),
});

const ThinkingLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);
const ThinkingFormatSchema = Type.Union([
  Type.Literal("openai"),
  Type.Literal("openrouter"),
  Type.Literal("deepseek"),
  Type.Literal("qwen"),
  Type.Literal("qwen-chat-template"),
  Type.Literal("zai"),
  Type.Literal("together"),
]);
const CustomModelConfigSchema = Type.Object({
  name: Type.Optional(Type.String({ maxLength: 80 })),
  api: Type.Optional(LanguageApiSchema),
  baseUrl: Type.Optional(Type.String({ pattern: "^https?://" })),
  usages: Type.Optional(CustomModelUsagesSchema),
  reasoning: Type.Optional(Type.Boolean()),
  thinkingLevels: Type.Optional(Type.Array(ThinkingLevelSchema)),
  thinkingFormat: Type.Optional(ThinkingFormatSchema),
  vision: Type.Optional(Type.Boolean()),
  contextWindow: Type.Optional(Type.Integer({ minimum: 1024, maximum: 10_000_000 })),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_000_000 })),
});

function describeModelConfig(provider: string, model: string, config?: CustomModelConfig): string {
  if (!config) return `${provider}/${model}: Pi defaults (reasoning off, text only, 128000 context, 16384 max output).`;
  const parts: string[] = [];
  if (config.name) parts.push(`name "${config.name}"`);
  if (config.reasoning !== undefined) {
    const levels = config.reasoning && config.thinkingLevels?.length ? ` (${config.thinkingLevels.join(", ")})` : "";
    const format = config.reasoning && config.thinkingFormat ? `, format ${config.thinkingFormat}` : "";
    parts.push(`reasoning ${config.reasoning ? "on" : "off"}${levels}${format}`);
  }
  if (config.vision !== undefined) parts.push(`vision ${config.vision ? "on" : "off"}`);
  if (config.contextWindow !== undefined) parts.push(`context ${config.contextWindow}`);
  if (config.maxTokens !== undefined) parts.push(`max output ${config.maxTokens}`);
  return `${provider}/${model}: ${parts.join(", ")}.`;
}

export function providersModule(): EngineModule {
  return ({ home, catalog, log, account, publish }) => {
    const keys = providerKeys(home);
    const saveState = (next: ReturnType<typeof readProvidersState>, dropped: string[] = [], droppedPiUrls: string[] = [], droppedPiExtras: string[] = []) => {
      const disabled = new Set(next.disabled);
      saveProvidersState(home, next, {
        dropped,
        piUrls: piUrlMap(next.urls, disabled),
        droppedPiUrls,
        piExtras: piExtraMap(next.extraModels, disabled),
        droppedPiExtras,
      });
    };
    const notify = (provider: string) => {
      keys.changed(provider);
      publish("providers.changed", { provider });
    };
    const listed = async (context: CallContext): Promise<Listed[]> => {
      const bundled = new Set((await bundledPlugins()).map((plugin) => plugin.manifest.name));
      const set = keys.read();
      const state = readProvidersState(home);
      const disabled = new Set(state.disabled);
      const installed = ((await catalog.get("plugin_list")?.run({}, context))?.data as { plugins?: InstalledPlugin[] } | undefined)?.plugins ?? [];
      // A provider's id is its address (`omg provider key <id>`, its page): a plugin named as another provider isn't one.
      const taken = new Set([...PROVIDERS.map((provider) => provider.id), ...PROVIDERS.flatMap((provider) => (provider.plugin ? [provider.plugin.name] : [])), ...state.custom.map((provider) => provider.id)]);
      // Installed plugins that make media, besides OhMyGame's own: each is a provider of its own, its key the plugin's.
      const added = installed.flatMap((plugin): Listed[] => {
        if (!plugin.provides?.length || taken.has(plugin.name)) return [];
        const secrets = Object.keys(plugin.keys);
        return [
          {
            id: plugin.name,
            title: plugin.displayName ? wordsIn(plugin.displayName) : plugin.name,
            ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
            kinds: PROVIDER_KINDS.filter((kind) => plugin.provides!.includes(kind)),
            set: secrets.every((key) => plugin.keys[key]),
            enabled: !disabled.has(plugin.name),
            plugin: plugin.name,
            ...(secrets.length === 1 ? { pluginKey: secrets[0] } : {}),
          },
        ];
      });
      // A media part whose plugin doesn't come with this Next is left out.
      return PROVIDERS.flatMap((provider): Listed[] => {
        const plugin = provider.plugin && bundled.has(provider.plugin.name) ? provider.plugin : undefined;
        const kinds = provider.kinds.filter((kind) => (kind === "language" ? provider.pi : plugin?.kinds.includes(kind)));
        if (!kinds.length) return [];
        const baseUrl = state.urls[provider.id];
        const extra = provider.pi ? state.extraModels[provider.id] : undefined;
        return [
          {
            id: provider.id,
            title: provider.title,
            kinds,
            keyUrl: provider.keyUrl,
            set: Boolean(set[provider.id]),
            enabled: !disabled.has(provider.id),
            ...(baseUrl ? { baseUrl } : {}),
            ...(provider.pi ? { canBaseUrl: true, defaultBaseUrl: provider.pi.defaultUrl, pi: provider.pi.provider, piApi: provider.pi.api } : {}),
            ...(extra?.models.length ? { extraModels: extra } : {}),
            ...(plugin ? { plugin: plugin.name, pluginKey: plugin.secret } : {}),
          },
        ];
      }).concat(
        added,
        state.custom.map((provider) => ({
          id: provider.id,
          title: provider.name,
          kinds: providerKinds(provider),
          set: Boolean(set[provider.id]),
          enabled: !disabled.has(provider.id),
          custom: {
            url: provider.url,
            api: provider.api,
            ...(provider.auth ? { auth: provider.auth } : {}),
            ...(provider.preset ? { preset: provider.preset } : {}),
            models: provider.models,
            ...(provider.discoveredModels ? { discoveredModels: provider.discoveredModels } : {}),
            ...(provider.modelConfigs ? { modelConfigs: provider.modelConfigs } : {}),
          },
        })),
      );
    };
    // Each enabled custom provider with image or video models registers its media entries (`<id> image` / `<id> video`).
    const syncMedia = () => {
      const state = readProvidersState(home);
      const disabled = new Set(state.disabled);
      const entries = state.custom.flatMap((provider) => {
        if (disabled.has(provider.id)) return [];
        const getKey = () => keys.get(provider.id);
        const imageModels = providerImageModels(provider);
        const videoModels = providerVideoModels(provider);
        return [
          ...(imageModels.length ? [customImageEntry(provider, imageModels, getKey)] : []),
          ...(videoModels.length ? [customVideoEntry(provider, videoModels, getKey)] : []),
        ];
      });
      for (const problem of catalog.replaceGroup("custom-providers", entries)) log(`custom provider: ${problem}`);
    };
    syncMedia();
    catalog.register(
      defineEntry({
        name: "providers",
        command: ["provider", "list"],
        agents: false,
        summary: "List the model providers and whose key is set",
        description: "A language model provider's key is for Pi's chats; a media one's installs its plugin. One key per company: OpenAI's is for both Pi and GPT Image.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        run: async (_input, context) => {
          const providers = await listed(context);
          const state = readProvidersState(home);
          const width = Math.max(...providers.map((provider) => provider.id.length));
          const text = providers
            .map((provider) => `${provider.id.padEnd(width)}  ${!provider.enabled ? "disabled" : provider.set ? "set     " : "not set "}  ${provider.title}${provider.custom ? ` (added: ${provider.custom.url})` : provider.baseUrl ? ` (${provider.baseUrl})` : ""}: ${provider.kinds.join(", ")}`)
            .join("\n");
          // OhMyGame's own models, paid from the account: no key, only signing in (gateway.ts keeps Pi's provider).
          const models = piProvider(home, OHMYGAME_PROVIDER)?.models;
          const ohmygameEnabled = !state.disabled.includes(OHMYGAME_PROVIDER);
          const ohmygame = { signedIn: Boolean(account.user()), enabled: ohmygameEnabled, models: Array.isArray(models) ? models.map((model: { id: string }) => model.id) : [] };
          const own = ohmygame.signedIn
            ? `OhMyGame's models from your account${ohmygameEnabled ? "" : " (disabled)"}: ${ohmygame.models.length ? ohmygame.models.join(", ") : "none yet"}`
            : "OhMyGame's models: sign in to OhMyGame to use them (omg account login), no key needed";
          return { text: `${own}\n${text}`, data: { providers, hiddenModels: state.hiddenModels, keptIn: keys.keptIn, ohmygame } };
        },
      }),
      defineEntry({
        name: "provider_key",
        command: ["provider", "key"],
        localOnly: true,
        summary: "Set or clear a model provider's key",
        description: "Kept like the sign-in (the system keychain, else a file only you can read) and never printed. A media provider's plugin is installed with its first key. Chats with Pi that are waiting start over with the new key.",
        risk: "secret",
        scope: "global",
        positional: ["provider", "value"],
        input: Type.Object({
          provider: Type.String({ minLength: 1, description: "Which provider (see `omg provider list`)" }),
          value: Type.Optional(Type.String({ description: "The key; an empty one clears it" })),
        }),
        run: async (input, context) => {
          const provider = (await listed(context)).find((each) => each.id === input.provider);
          if (!provider) throw new EngineError("invalid_input", `No provider ${input.provider}`, { next: "omg provider list" });
          if (input.value === undefined) return { text: `${provider.title}'s key is ${provider.set ? "set" : "not set"}`, data: { set: provider.set } };
          const value = input.value.trim();
          // One a plugin adds keeps its key with the plugin's.
          if (provider.plugin && !PROVIDERS.some((each) => each.id === provider.id)) {
            if (!provider.pluginKey) throw new EngineError("invalid_input", `${provider.title} keeps more than one key; set each with omg plugin config ${provider.plugin} <key> <value>`, { next: `omg plugin config ${provider.plugin}` });
            const result = await catalog.get("plugin_config")!.run({ plugin: provider.plugin, key: provider.pluginKey, value }, context);
            publish("providers.changed", { provider: provider.id });
            return { text: result.text, data: { set: Boolean(value) } };
          }
          keys.set(provider.id, value);
          const lines = [`${value ? "Set" : "Cleared"} ${provider.title}'s key (kept in ${keys.keptIn})`];
          let installed: string | undefined;
          const plugins = (await catalog.get("plugin_list")?.run({}, context))?.data as { plugins?: { name: string }[] } | undefined;
          if (value && provider.plugin && !plugins?.plugins?.some((plugin) => plugin.name === provider.plugin)) {
            const add = catalog.get("plugin_add");
            if (add) {
              await add.run({ source: provider.plugin }, context);
              installed = provider.plugin;
              lines.push(`Installed the ${provider.plugin} plugin for ${provider.kinds.filter((kind) => kind !== "language").join(", ")}`);
            }
          }
          publish("providers.changed", { provider: provider.id });
          return { text: lines.join("\n"), data: { set: Boolean(value), keptIn: keys.keptIn, ...(installed ? { installed } : {}) } };
        },
      }),
      defineEntry({
        name: "provider_add",
        command: ["provider", "add"],
        localOnly: true,
        summary: "Add a provider the list doesn't have, by its address and the API it speaks",
        description:
          "Adds a custom provider or relay. Language models sync into Pi for chats; image and video models register as `omg <id> image` / `omg <id> video` and appear in `omg gen`. Without --models, models are discovered from <url>/models and automatically classified. Adding one with the same name updates it unless --no-allow-overwrite is passed.",
        risk: "secret",
        scope: "global",
        positional: ["name", "url", "models"],
        input: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 60, description: "What to call it" }),
          url: Type.String({ pattern: "^https?://", description: "Its API's address, with /v1 when the service has it" }),
          models: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "The model ids to use" })),
          hiddenModels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Subset of `models` kept hidden until enabled on the provider page" })),
          discoveredModels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Subset of `models` discovered from `/models` (pruned when delisted on refresh)" })),
          modelConfigs: Type.Optional(Type.Record(Type.String(), CustomModelConfigSchema, { description: "Optional per-model usage and capability settings" })),
          api: Type.Optional(Type.Union(CUSTOM_APIS.map((api) => Type.Literal(api)), { default: "openai-completions", description: "Default language protocol (or openai-images)" })),
          auth: Type.Optional(Type.Union(CUSTOM_AUTH_MODES.map((mode) => Type.Literal(mode)), { description: "Authentication mode: api_key or none" })),
          preset: Type.Optional(Type.Union(CUSTOM_PRESETS.map((preset) => Type.Literal(preset)), { description: "Optional local service preset (ollama or lmstudio)" })),
          key: Type.Optional(Type.String({ description: "Its key; leave it out for one that needs none (a model on this computer)" })),
          allowOverwrite: Type.Optional(Type.Boolean({ default: true, description: "Allow replacing an existing custom provider with the same name" })),
        }),
        run: async (input, context) => {
          const before = readProvidersState(home);
          const api = input.api ?? "openai-completions";
          const normalized = normalizeUserBaseUrl(input.url);
          let url = normalized.url;
          const trimmedName = input.name.trim();
          const sameBefore = before.custom.find((provider) => provider.name.toLowerCase() === trimmedName.toLowerCase());
          if (sameBefore && input.allowOverwrite === false) {
            throw new EngineError("conflict", `A custom provider named "${sameBefore.name}" already exists.`);
          }
          const key = input.auth === "none" ? undefined : input.key?.trim() || (sameBefore && sameOrigin(sameBefore.url, url) ? keys.get(sameBefore.id) : undefined);
          let models = input.models?.map((model) => model.trim()).filter(Boolean);
          let discoveredConfigs: Record<string, CustomModelConfig> = {};
          let autoDiscovered = false;
          if (!models?.length) {
            if (isImageApi(api)) throw new EngineError("invalid_input", "Name the image models to use: omg provider add <name> <url> <model>... --api openai-images");
            try {
              const discovered = await discoverModels(url, api, key, context.signal);
              models = discovered.models;
              discoveredConfigs = discovered.modelConfigs;
              if (discovered.resolvedUrl) url = discovered.resolvedUrl;
              autoDiscovered = true;
            } catch (cause) {
              throw new EngineError("failed", `Couldn't list ${trimmedName}'s models (${cause instanceof Error ? cause.message : String(cause)}); name them: omg provider add "${trimmedName}" ${url} <model>...`);
            }
          }
          // Reload state after network I/O so concurrent edits to other settings aren't lost.
          const state = readProvidersState(home);
          const custom = state.custom;
          const same = custom.find((provider) => provider.name.toLowerCase() === trimmedName.toLowerCase());
          if (same && input.allowOverwrite === false) {
            throw new EngineError("conflict", `A custom provider named "${same.name}" already exists.`);
          }
          // A command another entry has (a plugin's) can't be a custom media provider's.
          const commands = new Set(catalog.document().entries.filter((entry) => !custom.some((provider) => entry.command[0] === provider.id)).map((entry) => entry.command[0]));
          const id = same?.id ?? customId(trimmedName, (taken) => PROVIDERS.some((provider) => provider.id === taken) || custom.some((provider) => provider.id === taken) || commands.has(taken));
          const uniqueModels = [...new Set(models)];
          const newlyAdded = same ? uniqueModels.filter((model) => !same.models.includes(model)) : uniqueModels;
          const catalogConfigs = await lookupModelsDev(newlyAdded, api, undefined, context.signal, url);
          const modelConfigs = mergeModelConfigs(
            uniqueModels,
            api,
            { ...discoveredConfigs, ...input.modelConfigs },
            same?.modelConfigs,
            same ? new Set(same.models) : undefined,
            catalogConfigs,
            url,
          );
          const discoveredModels = pruneDiscoveredModels(uniqueModels, autoDiscovered ? uniqueModels : (input.discoveredModels ?? same?.discoveredModels));
          const auth = input.auth ?? same?.auth;
          const preset = input.preset ?? same?.preset;
          const provider = buildCustomProvider({
            id,
            name: trimmedName,
            url,
            api,
            auth,
            preset,
            models: uniqueModels,
            discoveredModels,
            modelConfigs,
          });
          const hiddenModels = input.hiddenModels !== undefined
            ? replaceHiddenModels(state.hiddenModels, id, uniqueModels, input.hiddenModels)
            : same
              ? pruneHiddenModels(state.hiddenModels, id, uniqueModels)
              : state.hiddenModels;
          saveState({ ...state, hiddenModels, custom: [...custom.filter((each) => each.id !== id), provider] }, same && !providerLanguageModels(provider).length ? [id] : []);
          if (auth === "none") keys.set(id, "");
          else if (input.key?.trim()) keys.set(id, input.key.trim());
          else if (same && !sameOrigin(same.url, url)) keys.set(id, "");
          else keys.changed(id);
          publish("providers.changed", { provider: id });
          syncMedia();
          const kinds = providerKinds(provider);
          const firstLang = providerLanguageModels(provider)[0];
          const firstImg = providerImageModels(provider)[0]?.id;
          const firstVid = providerVideoModels(provider)[0]?.id;
          const use = firstLang
            ? `chats with Pi offer ${id}/${firstLang}`
            : firstImg
              ? `omg gen image --model ${id}/${firstImg}`
              : firstVid
                ? `omg gen video --model ${id}/${firstVid}`
                : `configure models in Settings → Providers`;
          return {
            text: `${same ? "Changed" : "Added"} ${provider.name} (${id}): ${provider.models.length} model${provider.models.length === 1 ? "" : "s"}, ${provider.models.slice(0, 5).join(", ")}${provider.models.length > 5 ? ", …" : ""}\nUse it: ${use}`,
            data: { id, models: provider.models, kinds },
          };
        },
      }),
      defineEntry({
        name: "provider_update",
        command: ["provider", "update"],
        agents: false,
        localOnly: true,
        summary: "Edit a custom provider's settings, or manage extra models on a built-in language provider",
        risk: "secret",
        scope: "global",
        positional: ["provider"],
        input: Type.Object({
          provider: Type.String({ minLength: 1, description: "Its id (see `omg provider list`)" }),
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "New display name" })),
          url: Type.Optional(Type.String({ pattern: "^https?://", description: "New Base URL" })),
          api: Type.Optional(Type.Union(CUSTOM_APIS.map((api) => Type.Literal(api)), { description: "New default protocol" })),
          auth: Type.Optional(Type.Union(CUSTOM_AUTH_MODES.map((mode) => Type.Literal(mode)), { description: "Authentication mode: api_key or none" })),
          models: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Model ids to use (empty clears extra models on a built-in provider)" })),
          hiddenModels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Subset of `models` kept hidden until enabled" })),
          discoveredModels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Subset of `models` discovered from `/models` (pruned when delisted on refresh)" })),
          modelConfigs: Type.Optional(Type.Record(Type.String(), CustomModelConfigSchema, { description: "Optional usage and capability settings for newly added models" })),
          key: Type.Optional(Type.String({ description: "New key (omit to keep current; empty string clears)" })),
        }),
        run: async (input, context) => {
          const before = readProvidersState(home);
          const foundBefore = before.custom.find((each) => each.id === input.provider);
          if (!foundBefore) {
            const spec = PROVIDERS.find((each) => each.id === input.provider && each.pi);
            if (!spec) throw new EngineError("not_found", `No custom or built-in language provider ${input.provider}.`, { next: "omg provider list" });
            if (input.models === undefined) throw new EngineError("invalid_input", "Pass --models to update extra models on a built-in provider.");
            const nextModels = [...new Set(input.models.map((each) => each.trim()).filter(Boolean))];
            const currentBefore = before.extraModels[spec.id];
            const added = currentBefore ? nextModels.filter((id) => !currentBefore.models.includes(id)) : nextModels;
            const catalogConfigs = added.length ? await lookupModelsDev(added, spec.pi!.api, spec.id, context.signal) : {};
            const state = readProvidersState(home);
            const current = state.extraModels[spec.id];
            const extraModels = { ...state.extraModels };
            if (nextModels.length) {
              const modelConfigs = mergeModelConfigs(
                nextModels,
                spec.pi!.api,
                input.modelConfigs,
                current?.modelConfigs,
                current ? new Set(current.models) : undefined,
                catalogConfigs,
              );
              extraModels[spec.id] = { models: nextModels, ...(modelConfigs ? { modelConfigs } : {}) };
            } else {
              delete extraModels[spec.id];
            }
            saveState({ ...state, extraModels }, [], [], !nextModels.length && current?.models.length ? [spec.pi!.provider] : []);
            notify(spec.id);
            return {
              text: nextModels.length
                ? `Updated ${spec.title} extra models: ${nextModels.length} model${nextModels.length === 1 ? "" : "s"}.`
                : `Cleared extra models for ${spec.title}.`,
              data: { provider: spec.id, models: nextModels, ...(extraModels[spec.id]?.modelConfigs ? { modelConfigs: extraModels[spec.id]!.modelConfigs } : {}) },
            };
          }
          const nextApi = input.api ?? foundBefore.api;
          const nextModels = input.models !== undefined ? [...new Set(input.models.map((each) => each.trim()).filter(Boolean))] : foundBefore.models;
          if (input.models !== undefined && !nextModels.length) throw new EngineError("invalid_input", "Keep at least one model id.");
          const nextUrlPreview = input.url ? normalizeUserBaseUrl(input.url).url : foundBefore.url;
          const added = nextModels.filter((id) => !foundBefore.models.includes(id));
          const catalogConfigs = added.length ? await lookupModelsDev(added, nextApi, undefined, context.signal, nextUrlPreview) : {};
          const state = readProvidersState(home);
          const found = state.custom.find((each) => each.id === input.provider);
          if (!found) throw new EngineError("not_found", `No custom provider ${input.provider}.`, { next: "omg provider list" });
          const nextName = input.name?.trim() || found.name;
          if (state.custom.some((each) => each.id !== found.id && each.name.toLowerCase() === nextName.toLowerCase())) {
            throw new EngineError("conflict", `A custom provider named "${nextName}" already exists.`);
          }
          const nextUrl = input.url ? normalizeUserBaseUrl(input.url).url : found.url;
          const nextAuth = input.auth ?? found.auth;
          const modelConfigs = mergeModelConfigs(nextModels, nextApi, input.modelConfigs, found.modelConfigs, new Set(found.models), catalogConfigs, nextUrl);
          const discoveredModels = pruneDiscoveredModels(nextModels, input.discoveredModels ?? found.discoveredModels);
          const hiddenModels =
            input.hiddenModels !== undefined
              ? replaceHiddenModels(state.hiddenModels, found.id, nextModels, input.hiddenModels)
              : pruneHiddenModels(state.hiddenModels, found.id, nextModels);
          const updated = buildCustomProvider({
            ...found,
            name: nextName,
            url: nextUrl,
            api: nextApi,
            auth: nextAuth,
            models: nextModels,
            discoveredModels,
            modelConfigs,
          });
          saveState(
            { ...state, hiddenModels, custom: state.custom.map((each) => (each.id === found.id ? updated : each)) },
            !providerLanguageModels(updated).length ? [found.id] : [],
          );
          if (nextAuth === "none") keys.set(found.id, "");
          else if (input.key !== undefined) keys.set(found.id, input.key.trim());
          else if (!sameOrigin(nextUrl, found.url)) keys.set(found.id, "");
          else keys.changed(found.id);
          publish("providers.changed", { provider: found.id });
          syncMedia();
          return { text: `Updated ${updated.name} (${updated.id}): ${updated.models.length} model${updated.models.length === 1 ? "" : "s"}.`, data: { provider: updated } };
        },
      }),
      defineEntry({
        name: "provider_fetch_models",
        command: ["provider", "fetch-models"],
        agents: false,
        localOnly: true,
        summary: "Fetch models listed by an endpoint, or refresh a provider's models",
        risk: "secret",
        scope: "global",
        input: Type.Object({
          provider: Type.Optional(Type.String({ minLength: 1, description: "Existing custom or built-in language provider id to fetch from" })),
          url: Type.Optional(Type.String({ pattern: "^https?://", description: "Endpoint Base URL (when not naming an existing provider)" })),
          api: Type.Optional(Type.Union(CUSTOM_APIS.map((api) => Type.Literal(api)), { description: "API protocol (defaults to the existing provider's API, or openai-completions)" })),
          key: Type.Optional(Type.String({ description: "Optional API key for the endpoint" })),
          refresh: Type.Optional(Type.Boolean({ default: false, description: "When true with --provider, refresh Pi's remote catalog (built-in) or merge newly discovered models (custom)" })),
        }),
        run: async (input, context) => {
          const before = readProvidersState(home);
          const existing = input.provider ? before.custom.find((each) => each.id === input.provider) : undefined;
          const builtIn = !existing && input.provider ? PROVIDERS.find((each) => each.id === input.provider && each.pi) : undefined;
          if (input.provider && !existing && !builtIn) throw new EngineError("not_found", `No custom or built-in language provider ${input.provider}.`, { next: "omg provider list" });
          if (builtIn && input.refresh) {
            const prefix = `${builtIn.pi!.provider}/`;
            const prior = ((await catalog.get("chat_models")?.run({ agent: "pi", all: true }, context).catch(() => undefined))?.data as { models?: { id: string }[] } | undefined)?.models ?? [];
            const known = new Set(prior.filter((model) => model.id.startsWith(prefix)).map((model) => model.id.slice(prefix.length)));
            const refreshed = await refreshPiCatalog(home, builtIn.pi!.provider, context.signal);
            const added = refreshed.filter((id) => !known.has(id));
            notify(builtIn.id);
            return {
              text: added.length ? `Found ${added.length} new model${added.length === 1 ? "" : "s"} for ${builtIn.title}.` : `No new models found for ${builtIn.title}.`,
              data: { models: refreshed, added },
            };
          }
          const builtInUrl = builtIn ? (before.urls[builtIn.id] ?? builtIn.pi!.defaultUrl) : undefined;
          const rawUrl = input.url ?? existing?.url ?? builtInUrl;
          if (!rawUrl) throw new EngineError("invalid_input", "Give --provider or --url.");
          const cleanedUrl = cleanBaseUrl(rawUrl);
          const api = input.api ?? existing?.api ?? builtIn?.pi!.api ?? "openai-completions";
          if (existing && input.refresh && (cleanedUrl !== existing.url || api !== existing.api)) {
            throw new EngineError("invalid_input", "Refresh requires the provider's saved URL and API. Omit --refresh to preview other settings.");
          }
          // Only reuse a provider's saved key when fetching from that provider's own origin.
          const savedOrigin = existing?.url ?? builtInUrl;
          const key =
            input.key?.trim() ||
            (savedOrigin && sameOrigin(cleanedUrl, savedOrigin)
              ? (existing ? keys.get(existing.id) : builtIn ? (keys.get(builtIn.id) ?? process.env[builtIn.pi!.env]) : undefined)
              : undefined);
          let fetched: Awaited<ReturnType<typeof discoverModels>>;
          try {
            fetched = await discoverModels(cleanedUrl, api, key, context.signal);
          } catch (cause) {
            throw new EngineError("failed", `Couldn't fetch models from ${cleanedUrl}: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
          const effectiveUrl = fetched.resolvedUrl ?? cleanedUrl;
          const catalogConfigs = await lookupModelsDev(fetched.models, api, builtIn?.id, context.signal, effectiveUrl);
          const mergedMeta: Record<string, CustomModelConfig> = {};
          for (const id of fetched.models) {
            const fromCatalog = Object.hasOwn(catalogConfigs, id) ? catalogConfigs[id] : undefined;
            const fromEndpoint = Object.hasOwn(fetched.modelConfigs, id) ? fetched.modelConfigs[id] : undefined;
            const usages = fetched.classifiedIds.has(id) ? fromEndpoint?.usages : (fromEndpoint?.usages ?? fromCatalog?.usages);
            const combined = fromCatalog || fromEndpoint ? cleanModelConfig({ ...fromCatalog, ...fromEndpoint, ...(usages !== undefined ? { usages } : {}) }, api) : undefined;
            if (combined) mergedMeta[id] = combined;
          }
          const fetchedMeta = Object.keys(mergedMeta).length ? { modelConfigs: mergedMeta } : {};
          if (existing && input.refresh) {
            // Only sync if the provider still uses the endpoint we queried.
            const latest = readProvidersState(home);
            const current = latest.custom.find((each) => each.id === existing.id);
            if (!current || current.url !== cleanedUrl || current.api !== api) {
              throw new EngineError("conflict", `${existing.name} changed while refreshing models; try again.`);
            }
            const known = new Set(current.models);
            const fetchedSet = new Set(fetched.models);
            const previouslyDiscovered = new Set(current.discoveredModels ?? []);
            const added = fetched.models.filter((id) => !known.has(id));
            // Only prune models known to have come from `/models` and only when the endpoint response was complete.
            const removed = fetched.truncated ? [] : current.models.filter((id) => previouslyDiscovered.has(id) && !fetchedSet.has(id));
            const removedSet = new Set(removed);
            const nextModels = [...current.models.filter((id) => !removedSet.has(id)), ...added];
            const nextDiscovered = pruneDiscoveredModels(nextModels, [
              ...(fetched.truncated ? previouslyDiscovered : []),
              ...fetched.models,
            ]);
            const discoveredChanged = JSON.stringify(nextDiscovered ?? []) !== JSON.stringify(current.discoveredModels ?? []);
            if (added.length || removed.length || discoveredChanged) {
              const modelConfigs = mergeModelConfigs(nextModels, current.api, mergedMeta, current.modelConfigs, known, catalogConfigs, current.url);
              const hiddenModels = pruneHiddenModels(latest.hiddenModels, current.id, nextModels);
              const updated = buildCustomProvider({
                ...current,
                models: nextModels,
                discoveredModels: nextDiscovered,
                modelConfigs,
              });
              saveState({ ...latest, hiddenModels, custom: latest.custom.map((each) => (each.id === current.id ? updated : each)) });
              if (added.length || removed.length) {
                notify(current.id);
                syncMedia();
              }
            }
            const summary =
              added.length && removed.length
                ? `Updated ${current.name}: added ${added.length}, removed ${removed.length} model${removed.length === 1 ? "" : "s"}.`
                : added.length
                  ? `Found ${added.length} new model${added.length === 1 ? "" : "s"} for ${current.name}.`
                  : removed.length
                    ? `Removed ${removed.length} delisted model${removed.length === 1 ? "" : "s"} from ${current.name}.`
                    : `No model changes for ${current.name}.`;
            return {
              text: summary,
              data: {
                models: fetched.models,
                ...fetchedMeta,
                added,
                removed,
                ...(fetched.resolvedUrl ? { resolvedUrl: fetched.resolvedUrl } : {}),
                ...(fetched.truncated ? { truncated: true } : {}),
              },
            };
          }
          return {
            text: `Found ${fetched.models.length} model${fetched.models.length === 1 ? "" : "s"}.`,
            data: {
              models: fetched.models,
              ...fetchedMeta,
              ...(fetched.resolvedUrl ? { resolvedUrl: fetched.resolvedUrl } : {}),
              ...(fetched.truncated ? { truncated: true } : {}),
            },
          };
        },
      }),
      defineEntry({
        name: "provider_model",
        command: ["provider", "model"],
        agents: false,
        localOnly: true,
        summary: "Show, configure, or remove a custom model's usages and capabilities",
        description:
          "Configures one model belonging to a custom provider (or a built-in provider's extra models), including its usages (language / image / video), protocol override, reasoning, vision, and token limits. Leave out all options to inspect; pass --reset to restore defaults or --remove to delete a custom model.",
        risk: "write",
        scope: "global",
        positional: ["provider", "model"],
        input: Type.Object({
          provider: Type.String({ minLength: 1, description: "Provider id (see `omg provider list`)" }),
          model: Type.String({ minLength: 1, description: "Model id belonging to that provider" }),
          name: Type.Optional(Type.String({ maxLength: 80, description: "Display name in pickers (empty string clears)" })),
          api: Type.Optional(Type.Union([Type.Literal("default"), ...CUSTOM_LANGUAGE_APIS.map((api) => Type.Literal(api))], { description: "Per-model language protocol override (`default` inherits the provider's protocol)" })),
          baseUrl: Type.Optional(Type.String({ description: "Per-model language Base URL override (empty string inherits the provider's URL)" })),
          usages: Type.Optional(CustomModelUsagesSchema),
          reasoning: Type.Optional(Type.Boolean({ description: "Whether the model supports thinking / reasoning levels (--no-reasoning disables)" })),
          thinkingLevels: Type.Optional(Type.Array(ThinkingLevelSchema, { description: "Allowed thinking levels when reasoning is enabled (empty list restores Pi defaults)" })),
          thinkingFormat: Type.Optional(
            Type.Union([Type.Literal("auto"), ...CUSTOM_THINKING_FORMATS.map((fmt) => Type.Literal(fmt))], {
              description: "OpenAI-completions thinking parameter format (`auto` lets Pi detect it)",
            }),
          ),
          vision: Type.Optional(Type.Boolean({ description: "Whether the model accepts image input (--no-vision disables)" })),
          contextWindow: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000, description: "Context window in tokens (0 restores Pi default: 128000)" })),
          maxTokens: Type.Optional(Type.Integer({ minimum: 0, maximum: 2_000_000, description: "Max output tokens per reply (0 restores Pi default: 16384)" })),
          reset: Type.Optional(Type.Boolean({ default: false, description: "Clear all overrides for this model and restore defaults" })),
          remove: Type.Optional(Type.Boolean({ default: false, description: "Remove this model from a custom provider" })),
        }),
        run: async (input) => {
          const state = readProvidersState(home);
          const found = state.custom.find((each) => each.id === input.provider);
          const builtIn = !found ? PROVIDERS.find((each) => each.id === input.provider && each.pi) : undefined;
          const builtInExtra = builtIn ? state.extraModels[builtIn.id] : undefined;
          if (!found && !builtIn) throw new EngineError("not_found", `No custom or built-in language provider ${input.provider}.`, { next: "omg provider list" });
          const providerApi = found ? found.api : builtIn!.pi!.api;
          const providerTitle = found ? found.name : builtIn!.title;
          const providerId = found ? found.id : builtIn!.id;
          const providerModels = found ? found.models : (builtInExtra?.models ?? []);
          const providerConfigs = found ? found.modelConfigs : builtInExtra?.modelConfigs;
          if (!providerModels.includes(input.model)) throw new EngineError("not_found", `${providerTitle} has no custom model ${input.model}.`, { next: "omg provider list" });
          if (input.remove) {
            if (!found) throw new EngineError("invalid_input", "Use `omg provider update` to remove extra models from a built-in provider.");
            const nextModels = found.models.filter((id) => id !== input.model);
            const nextDiscovered = pruneDiscoveredModels(nextModels, found.discoveredModels);
            const nextConfigs = pruneModelConfigs(nextModels, found.api, found.modelConfigs);
            const updated = buildCustomProvider({
              ...found,
              models: nextModels,
              discoveredModels: nextDiscovered,
              modelConfigs: nextConfigs,
            });
            const hiddenModels = pruneHiddenModels(state.hiddenModels, found.id, nextModels);
            saveState({ ...state, hiddenModels, custom: state.custom.map((each) => (each.id === found.id ? updated : each)) }, !providerLanguageModels(updated).length ? [found.id] : []);
            notify(found.id);
            syncMedia();
            return { text: `Removed ${input.model} from ${found.name}.`, data: { provider: found.id, model: input.model, removed: true } };
          }
          const current = providerConfigs && Object.hasOwn(providerConfigs, input.model) ? providerConfigs[input.model] : undefined;
          const changing =
            input.reset === true ||
            input.name !== undefined ||
            input.api !== undefined ||
            input.baseUrl !== undefined ||
            input.usages !== undefined ||
            input.reasoning !== undefined ||
            input.thinkingLevels !== undefined ||
            input.thinkingFormat !== undefined ||
            input.vision !== undefined ||
            input.contextWindow !== undefined ||
            input.maxTokens !== undefined;
          if (!changing) {
            return { text: describeModelConfig(providerId, input.model, current), data: { provider: providerId, model: input.model, ...(current ? { config: current } : {}) } };
          }
          if (!found && (input.usages !== undefined || input.api !== undefined || input.baseUrl !== undefined)) {
            throw new EngineError("invalid_input", "Per-model usages and protocol overrides apply only to custom providers.");
          }
          if (input.contextWindow !== undefined && input.contextWindow > 0 && input.contextWindow < 1024) {
            throw new EngineError("invalid_input", "Context window must be at least 1024 tokens, or 0 for default.");
          }
          const next: CustomModelConfig = input.reset ? {} : { ...current };
          if (input.name !== undefined) {
            const trimmed = input.name.trim();
            if (trimmed) next.name = trimmed;
            else delete next.name;
          }
          if (input.usages !== undefined) {
            next.usages = input.usages;
          }
          if (input.api !== undefined) {
            if (input.api === "default" || input.api === providerApi) delete next.api;
            else next.api = input.api;
          }
          if (input.baseUrl !== undefined) {
            const trimmed = input.baseUrl.trim();
            if (trimmed) next.baseUrl = cleanBaseUrl(trimmed);
            else delete next.baseUrl;
          }
          const nextUsages = effectiveUsages(providerApi, next);
          const effectiveLangApi = next.api ?? (isImageApi(providerApi) ? "openai-completions" : providerApi);
          if (input.thinkingFormat !== undefined && input.thinkingFormat !== "auto" && effectiveLangApi !== "openai-completions") {
            throw new EngineError("invalid_input", "Thinking format applies only to openai-completions providers.");
          }
          if (nextUsages.language) {
            if (input.reasoning !== undefined) {
              next.reasoning = input.reasoning;
              if (!input.reasoning) {
                delete next.thinkingLevels;
                delete next.thinkingFormat;
              }
            }
            if (input.thinkingLevels !== undefined) {
              if (input.thinkingLevels.length) {
                if (next.reasoning === false) throw new EngineError("invalid_input", "Enable reasoning before setting thinking levels.");
                next.reasoning = true;
                next.thinkingLevels = CUSTOM_THINKING_LEVELS.filter((level) => input.thinkingLevels!.includes(level));
              } else {
                delete next.thinkingLevels;
              }
            }
            if (input.thinkingFormat !== undefined) {
              if (input.thinkingFormat === "auto") {
                delete next.thinkingFormat;
              } else {
                if (next.reasoning === false) throw new EngineError("invalid_input", "Enable reasoning before setting a thinking format.");
                next.reasoning = true;
                next.thinkingFormat = input.thinkingFormat;
              }
            }
            if (input.vision !== undefined) next.vision = input.vision;
            if (input.contextWindow !== undefined) {
              if (input.contextWindow === 0) delete next.contextWindow;
              else next.contextWindow = input.contextWindow;
            }
            if (input.maxTokens !== undefined) {
              if (input.maxTokens === 0) delete next.maxTokens;
              else next.maxTokens = input.maxTokens;
            }
            if (next.contextWindow !== undefined && next.maxTokens !== undefined && next.maxTokens > next.contextWindow) {
              throw new EngineError("invalid_input", "Max output tokens cannot exceed the context window.");
            }
          }
          const cleaned = cleanModelConfig(next, providerApi);
          const nextEntries = Object.entries(providerConfigs ?? {}).filter(([key]) => key !== input.model);
          if (cleaned) nextEntries.push([input.model, cleaned]);
          const pruned = pruneModelConfigs(providerModels, providerApi, Object.fromEntries(nextEntries));
          if (found) {
            const updated = buildCustomProvider({
              ...found,
              modelConfigs: pruned,
            });
            // Giving a previously unassigned model its first use automatically unhides it so it's immediately usable.
            const wasUnassigned = !effectiveUsages(found.api, current).language && !effectiveUsages(found.api, current).image && !effectiveUsages(found.api, current).video;
            const nowAssigned = Boolean(nextUsages.language || nextUsages.image || nextUsages.video);
            const hiddenModels =
              wasUnassigned && nowAssigned
                ? state.hiddenModels.filter((id) => id !== `${found.id}/${input.model}`)
                : state.hiddenModels;
            saveState({ ...state, hiddenModels, custom: state.custom.map((each) => (each.id === found.id ? updated : each)) }, !providerLanguageModels(updated).length ? [found.id] : []);
            syncMedia();
          } else {
            const extraModels = {
              ...state.extraModels,
              [builtIn!.id]: { models: providerModels, ...(pruned ? { modelConfigs: pruned } : {}) },
            };
            saveState({ ...state, extraModels });
          }
          notify(providerId);
          return {
            text: `Updated ${describeModelConfig(providerId, input.model, cleaned)}`,
            data: { provider: providerId, model: input.model, ...(cleaned ? { config: cleaned } : {}) },
          };
        },
      }),
      defineEntry({
        name: "provider_url",
        command: ["provider", "url"],
        agents: false,
        localOnly: true,
        summary: "Set or clear a custom Base URL for a built-in language provider",
        risk: "write",
        scope: "global",
        positional: ["provider", "url"],
        input: Type.Object({
          provider: Type.String({ minLength: 1, description: "Built-in provider id (see `omg provider list`)" }),
          url: Type.Optional(Type.String({ description: "Custom Base URL (http(s)://...); empty string restores the default" })),
        }),
        run: async (input) => {
          const spec = PROVIDERS.find((each) => each.id === input.provider && each.pi);
          if (!spec) throw new EngineError("invalid_input", `${input.provider} is not a built-in language provider that supports a custom Base URL.`, { next: "omg provider list" });
          const state = readProvidersState(home);
          if (input.url === undefined) {
            const current = state.urls[spec.id];
            return { text: current ? `${spec.title} Base URL: ${current}` : `${spec.title} uses its default Base URL.`, data: { provider: spec.id, ...(current ? { url: current } : {}) } };
          }
          const trimmed = input.url.trim();
          const cleaned = trimmed ? cleanBaseUrl(trimmed) : "";
          const urls = { ...state.urls };
          const hadUrl = Boolean(urls[spec.id]);
          if (cleaned) urls[spec.id] = cleaned;
          else delete urls[spec.id];
          saveState({ ...state, urls }, [], !cleaned && hadUrl ? [spec.pi!.provider] : []);
          notify(spec.id);
          return { text: cleaned ? `Set ${spec.title} Base URL to ${cleaned}.` : `Restored ${spec.title}'s default Base URL.`, data: { provider: spec.id, ...(cleaned ? { url: cleaned } : {}) } };
        },
      }),
      defineEntry({
        name: "provider_enable",
        command: ["provider", "enable"],
        agents: false,
        localOnly: true,
        summary: "Enable or disable a provider while keeping its key and models",
        risk: "write",
        scope: "global",
        positional: ["provider"],
        input: Type.Object({
          provider: Type.String({ minLength: 1, description: "Provider id (see `omg provider list`)" }),
          enabled: Type.Boolean({ default: true, description: "Use --no-enabled to disable" }),
        }),
        run: async (input, context) => {
          if (input.provider === OHMYGAME_PROVIDER) {
            const state = readProvidersState(home);
            const disabled = new Set(state.disabled);
            if (input.enabled) disabled.delete(OHMYGAME_PROVIDER);
            else disabled.add(OHMYGAME_PROVIDER);
            saveState({ ...state, disabled: [...disabled] });
            notify(OHMYGAME_PROVIDER);
            return { text: `${input.enabled ? "Enabled" : "Disabled"} OhMyGame.`, data: { provider: OHMYGAME_PROVIDER, enabled: input.enabled } };
          }
          const found = (await listed(context)).find((each) => each.id === input.provider);
          if (!found) throw new EngineError("not_found", `No provider ${input.provider}.`, { next: "omg provider list" });
          const state = readProvidersState(home);
          const disabled = new Set(state.disabled);
          if (input.enabled) disabled.delete(found.id);
          else disabled.add(found.id);
          const spec = PROVIDERS.find((each) => each.id === found.id && each.pi);
          const droppedPiUrls = !input.enabled && spec && state.urls[spec.id] ? [spec.pi!.provider] : [];
          const droppedPiExtras = !input.enabled && spec && state.extraModels[spec.id]?.models.length ? [spec.pi!.provider] : [];
          saveState({ ...state, disabled: [...disabled] }, [], droppedPiUrls, droppedPiExtras);
          notify(found.id);
          syncMedia();
          return { text: `${input.enabled ? "Enabled" : "Disabled"} ${found.title}.`, data: { provider: found.id, enabled: input.enabled } };
        },
      }),
      defineEntry({
        name: "provider_models",
        command: ["provider", "models"],
        agents: false,
        localOnly: true,
        summary: "Show or hide individual models in pickers",
        risk: "write",
        scope: "global",
        input: Type.Object({
          hide: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Model ids (`<provider>/<model>`) to hide" })),
          show: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Model ids (`<provider>/<model>`) to show again" })),
        }),
        run: async (input) => {
          const state = readProvidersState(home);
          const hidden = new Set(state.hiddenModels);
          for (const id of input.hide ?? []) hidden.add(id.trim());
          for (const id of input.show ?? []) hidden.delete(id.trim());
          const nextHidden = [...hidden].filter(Boolean);
          saveState({ ...state, hiddenModels: nextHidden });
          publish("providers.changed", { hiddenModels: nextHidden.length });
          return { text: `${nextHidden.length} hidden model${nextHidden.length === 1 ? "" : "s"}.`, data: { hiddenModels: nextHidden } };
        },
      }),
      defineEntry({
        name: "provider_remove",
        command: ["provider", "remove"],
        agents: false,
        localOnly: true,
        summary: "Remove a provider you added, with its key",
        risk: "write",
        scope: "global",
        positional: ["provider"],
        input: Type.Object({ provider: Type.String({ minLength: 1, description: "Its id (see `omg provider list`)" }) }),
        run: async (input) => {
          const state = readProvidersState(home);
          const found = state.custom.find((provider) => provider.id === input.provider);
          if (!found) throw new EngineError("not_found", PROVIDERS.some((provider) => provider.id === input.provider) ? `${input.provider} comes with OhMyGame; clear its key instead: omg provider key ${input.provider} ""` : `No provider ${input.provider} was added`, { next: "omg provider list" });
          saveState(
            {
              ...state,
              custom: state.custom.filter((provider) => provider.id !== found.id),
              disabled: state.disabled.filter((id) => id !== found.id),
              hiddenModels: state.hiddenModels.filter((model) => !model.startsWith(`${found.id}/`)),
            },
            [found.id],
          );
          keys.set(found.id, "");
          publish("providers.changed", { provider: found.id });
          syncMedia();
          return { text: `Removed ${found.name} with its key` };
        },
      }),
    );
    return { async stop() {} };
  };
}
