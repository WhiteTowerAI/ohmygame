// Official provider specifications: dependency-free metadata shared by the provider module, plugin credential
// ownership checks, bundled-seed enumeration, and packaging (`scripts/package.ts`).
import type { CustomLanguageApi } from "./custom.ts";

export const PROVIDER_KINDS = ["language", "image", "video", "audio", "3d"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export interface ProviderSpec {
  id: string;
  title: string;
  kinds: ProviderKind[];
  /** Where people make a key. */
  keyUrl?: string;
  /** Multi-vendor aggregator / gateway serving models from several upstream makers. */
  gateway?: true;
  /** Pi's provider, key env var, wire API, and default Base URL for model discovery and extra models. */
  pi?: {
    provider: string;
    env?: string;
    /** True when Pi's default env var is shared across sibling providers; isolated via `$OMG_PROVIDER_KEY_*` in `models.json`. */
    sharedEnv?: true;
    /** True when Pi's default env var is shared across sibling multi-step providers so disabling must not blank it. */
    noEnvClear?: true;
    /** True when the provider authenticates strictly via OAuth and accepts no API key. */
    oauthOnly?: true;
    /** True when API key setup in Pi requires multiple interactive fields (e.g. AWS, Vertex, Cloudflare). */
    multiStepApiKey?: true;
    /** True when the provider requires a user-supplied endpoint URL alongside its API key (e.g. Azure OpenAI). */
    requiresBaseUrl?: true;
    api: CustomLanguageApi;
    defaultUrl: string;
    /** False on multi-endpoint providers where one Base URL override cannot apply to every model. */
    canBaseUrl?: false;
  };
  /** The official plugin that makes its media, which secret is shared, and the exact hosts permitted for that shared key. */
  plugin?: { name: string; secret: string; kinds: ProviderKind[]; hosts: readonly string[] };
}

/** The list Settings shows, in its order: the ones most people have first. */
export const PROVIDERS: ProviderSpec[] = [
  { id: "openai", title: "OpenAI", kinds: ["language", "image"], keyUrl: "https://platform.openai.com/api-keys", pi: { provider: "openai", env: "OPENAI_API_KEY", api: "openai-responses", defaultUrl: "https://api.openai.com/v1" }, plugin: { name: "openai", secret: "apiKey", kinds: ["image"], hosts: ["api.openai.com"] } },
  { id: "anthropic", title: "Anthropic", kinds: ["language"], keyUrl: "https://console.anthropic.com/settings/keys", pi: { provider: "anthropic", env: "ANTHROPIC_API_KEY", api: "anthropic-messages", defaultUrl: "https://api.anthropic.com/v1" } },
  { id: "google", title: "Google Gemini", kinds: ["language", "image"], keyUrl: "https://aistudio.google.com/apikey", pi: { provider: "google", env: "GEMINI_API_KEY", api: "google-generative-ai", defaultUrl: "https://generativelanguage.googleapis.com/v1beta" }, plugin: { name: "gemini", secret: "apiKey", kinds: ["image"], hosts: ["generativelanguage.googleapis.com"] } },
  { id: "openrouter", title: "OpenRouter", kinds: ["language", "image", "video"], keyUrl: "https://openrouter.ai/settings/keys", gateway: true, pi: { provider: "openrouter", env: "OPENROUTER_API_KEY", api: "openai-completions", defaultUrl: "https://openrouter.ai/api/v1" }, plugin: { name: "openrouter", secret: "apiKey", kinds: ["image", "video"], hosts: ["openrouter.ai"] } },
  { id: "deepseek", title: "DeepSeek", kinds: ["language"], keyUrl: "https://platform.deepseek.com/api_keys", pi: { provider: "deepseek", env: "DEEPSEEK_API_KEY", api: "openai-completions", defaultUrl: "https://api.deepseek.com/v1" } },
  { id: "fal", title: "fal", kinds: ["image", "video", "audio", "3d"], keyUrl: "https://fal.ai/dashboard/keys", plugin: { name: "fal", secret: "apiKey", kinds: ["image", "video", "audio", "3d"], hosts: ["queue.fal.run"] } },
  { id: "volcengine", title: "Volcengine Ark", kinds: ["image", "video", "audio"], keyUrl: "https://console.volcengine.com/ark", plugin: { name: "volcengine", secret: "apiKey", kinds: ["image", "video", "audio"], hosts: ["ark.cn-beijing.volces.com"] } },
  { id: "minimax", title: "MiniMax", kinds: ["language", "video"], keyUrl: "https://platform.minimax.io", pi: { provider: "minimax", env: "MINIMAX_API_KEY", api: "anthropic-messages", defaultUrl: "https://api.minimax.io/anthropic" }, plugin: { name: "minimax", secret: "apiKey", kinds: ["video"], hosts: ["api.minimax.io"] } },
  { id: "elevenlabs", title: "ElevenLabs", kinds: ["audio"], keyUrl: "https://elevenlabs.io/app/settings/api-keys", plugin: { name: "elevenlabs", secret: "apiKey", kinds: ["audio"], hosts: ["api.elevenlabs.io"] } },
  { id: "fish-audio", title: "Fish Audio", kinds: ["audio"], keyUrl: "https://fish.audio/app/api-keys", plugin: { name: "fish-audio", secret: "apiKey", kinds: ["audio"], hosts: ["api.fish.audio"] } },
  { id: "meshy", title: "Meshy", kinds: ["3d"], keyUrl: "https://www.meshy.ai/settings/api", plugin: { name: "meshy", secret: "apiKey", kinds: ["3d"], hosts: ["api.meshy.ai"] } },
  { id: "tripo", title: "Tripo", kinds: ["3d"], keyUrl: "https://platform.tripo3d.ai/api-keys", plugin: { name: "tripo", secret: "apiKey", kinds: ["3d"], hosts: ["openapi.tripo3d.ai"] } },
  { id: "hyper3d", title: "Hyper3D Rodin", kinds: ["3d"], keyUrl: "https://hyper3d.ai/api-dashboard", plugin: { name: "hyper3d", secret: "apiKey", kinds: ["3d"], hosts: ["api.hyper3d.com"] } },
  { id: "voxa3d", title: "Voxa3D", kinds: ["3d"], keyUrl: "https://voxa3d.ai", plugin: { name: "voxa3d", secret: "apiKey", kinds: ["3d"], hosts: ["voxa3d.ai"] } },
  { id: "xai", title: "xAI", kinds: ["language"], keyUrl: "https://console.x.ai", pi: { provider: "xai", env: "XAI_API_KEY", api: "openai-responses", defaultUrl: "https://api.x.ai/v1" } },
  { id: "mistral", title: "Mistral", kinds: ["language"], keyUrl: "https://console.mistral.ai/api-keys", pi: { provider: "mistral", env: "MISTRAL_API_KEY", api: "openai-completions", defaultUrl: "https://api.mistral.ai" } },
  { id: "groq", title: "Groq", kinds: ["language"], keyUrl: "https://console.groq.com/keys", pi: { provider: "groq", env: "GROQ_API_KEY", api: "openai-completions", defaultUrl: "https://api.groq.com/openai/v1" } },
  { id: "moonshot", title: "Moonshot AI (Kimi)", kinds: ["language"], keyUrl: "https://platform.moonshot.ai/console/api-keys", pi: { provider: "moonshotai", env: "MOONSHOT_API_KEY", sharedEnv: true, api: "openai-completions", defaultUrl: "https://api.moonshot.ai/v1" } },
  // China-region and plan-specific platforms: each region or plan has its own key and endpoint in Pi.
  { id: "moonshotai-cn", title: "Moonshot AI (China)", kinds: ["language"], keyUrl: "https://platform.moonshot.cn/console/api-keys", pi: { provider: "moonshotai-cn", env: "MOONSHOT_API_KEY", sharedEnv: true, api: "openai-completions", defaultUrl: "https://api.moonshot.cn/v1" } },
  { id: "kimi-coding", title: "Kimi For Coding", kinds: ["language"], keyUrl: "https://www.kimi.com/code/console", pi: { provider: "kimi-coding", env: "KIMI_API_KEY", api: "openai-completions", defaultUrl: "https://api.kimi.com/coding/v1" } },
  { id: "minimax-cn", title: "MiniMax (China)", kinds: ["language"], keyUrl: "https://platform.minimaxi.com", pi: { provider: "minimax-cn", env: "MINIMAX_CN_API_KEY", api: "anthropic-messages", defaultUrl: "https://api.minimaxi.com/anthropic" } },
  { id: "zhipu", title: "Zhipu (GLM Coding Plan)", kinds: ["language"], keyUrl: "https://open.bigmodel.cn/usercenter/apikeys", pi: { provider: "zai-coding-cn", env: "ZAI_CODING_CN_API_KEY", api: "openai-completions", defaultUrl: "https://open.bigmodel.cn/api/coding/paas/v4" } },
  { id: "zai", title: "Z.ai (GLM Coding Plan)", kinds: ["language"], keyUrl: "https://z.ai/manage-apikey/apikey-list", pi: { provider: "zai", env: "ZAI_API_KEY", api: "openai-completions", defaultUrl: "https://api.z.ai/api/coding/paas/v4" } },
  // Multi-vendor gateways.
  { id: "opencode", title: "OpenCode Zen", kinds: ["language"], keyUrl: "https://opencode.ai/auth", gateway: true, pi: { provider: "opencode", env: "OPENCODE_API_KEY", sharedEnv: true, api: "openai-completions", defaultUrl: "https://opencode.ai/inference/openai/v1", canBaseUrl: false } },
  { id: "opencode-go", title: "OpenCode Go", kinds: ["language"], keyUrl: "https://opencode.ai/auth", gateway: true, pi: { provider: "opencode-go", env: "OPENCODE_API_KEY", sharedEnv: true, api: "openai-completions", defaultUrl: "https://opencode.ai/inference/go/openai/v1", canBaseUrl: false } },
  { id: "vercel-ai-gateway", title: "Vercel AI Gateway", kinds: ["language"], keyUrl: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai%2Fapi-keys", gateway: true, pi: { provider: "vercel-ai-gateway", env: "AI_GATEWAY_API_KEY", api: "anthropic-messages", defaultUrl: "https://ai-gateway.vercel.sh" } },
  // Qwen Token Plan, Xiaomi, Ant Ling, and global inference platforms built into Pi.
  { id: "qwen-token-plan-cn", title: "Qwen Token Plan Team (China)", kinds: ["language"], keyUrl: "https://bailian.console.aliyun.com", pi: { provider: "qwen-token-plan-cn", env: "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", api: "openai-completions", defaultUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1" } },
  { id: "qwen-token-plan", title: "Qwen Token Plan Team", kinds: ["language"], keyUrl: "https://modelstudio.console.alibabacloud.com", pi: { provider: "qwen-token-plan", env: "QWEN_TOKEN_PLAN_TEAM_API_KEY", api: "openai-completions", defaultUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1" } },
  { id: "qwen-token-plan-individual-cn", title: "Qwen Token Plan Individual (China)", kinds: ["language"], keyUrl: "https://bailian.console.aliyun.com", pi: { provider: "qwen-token-plan-individual-cn", env: "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", api: "openai-completions", defaultUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1" } },
  { id: "qwen-token-plan-individual", title: "Qwen Token Plan Individual", kinds: ["language"], keyUrl: "https://modelstudio.console.alibabacloud.com", pi: { provider: "qwen-token-plan-individual", env: "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", api: "openai-completions", defaultUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1" } },
  { id: "fireworks", title: "Fireworks", kinds: ["language"], keyUrl: "https://fireworks.ai/account/api-keys", pi: { provider: "fireworks", env: "FIREWORKS_API_KEY", api: "openai-completions", defaultUrl: "https://api.fireworks.ai/inference/v1" } },
  { id: "together", title: "Together", kinds: ["language"], keyUrl: "https://api.together.ai/settings/api-keys", pi: { provider: "together", env: "TOGETHER_API_KEY", api: "openai-completions", defaultUrl: "https://api.together.ai/v1" } },
  { id: "cerebras", title: "Cerebras", kinds: ["language"], keyUrl: "https://cloud.cerebras.ai", pi: { provider: "cerebras", env: "CEREBRAS_API_KEY", api: "openai-completions", defaultUrl: "https://api.cerebras.ai/v1" } },
  { id: "nvidia", title: "NVIDIA", kinds: ["language"], keyUrl: "https://build.nvidia.com", pi: { provider: "nvidia", env: "NVIDIA_API_KEY", api: "openai-completions", defaultUrl: "https://integrate.api.nvidia.com/v1" } },
  { id: "huggingface", title: "Hugging Face", kinds: ["language"], keyUrl: "https://huggingface.co/settings/tokens", pi: { provider: "huggingface", env: "HF_TOKEN", api: "openai-completions", defaultUrl: "https://router.huggingface.co/v1" } },
  { id: "baseten", title: "Baseten", kinds: ["language"], keyUrl: "https://app.baseten.co/settings/api_keys", pi: { provider: "baseten", env: "BASETEN_API_KEY", api: "openai-completions", defaultUrl: "https://inference.baseten.co/v1" } },
  { id: "meta", title: "Meta", kinds: ["language"], keyUrl: "https://llama.developer.meta.com", pi: { provider: "meta", env: "META_API_KEY", api: "openai-responses", defaultUrl: "https://api.meta.ai/v1" } },
  { id: "xiaomi", title: "Xiaomi", kinds: ["language"], keyUrl: "https://platform.xiaomimimo.com", pi: { provider: "xiaomi", env: "XIAOMI_API_KEY", api: "openai-completions", defaultUrl: "https://api.xiaomimimo.com/v1" } },
  { id: "xiaomi-token-plan-cn", title: "Xiaomi Token Plan (China)", kinds: ["language"], keyUrl: "https://platform.xiaomimimo.com", pi: { provider: "xiaomi-token-plan-cn", env: "XIAOMI_TOKEN_PLAN_CN_API_KEY", api: "openai-completions", defaultUrl: "https://token-plan-cn.xiaomimimo.com/v1" } },
  { id: "xiaomi-token-plan-sgp", title: "Xiaomi Token Plan (Singapore)", kinds: ["language"], keyUrl: "https://platform.xiaomimimo.com", pi: { provider: "xiaomi-token-plan-sgp", env: "XIAOMI_TOKEN_PLAN_SGP_API_KEY", api: "openai-completions", defaultUrl: "https://token-plan-sgp.xiaomimimo.com/v1" } },
  { id: "xiaomi-token-plan-ams", title: "Xiaomi Token Plan (Amsterdam)", kinds: ["language"], keyUrl: "https://platform.xiaomimimo.com", pi: { provider: "xiaomi-token-plan-ams", env: "XIAOMI_TOKEN_PLAN_AMS_API_KEY", api: "openai-completions", defaultUrl: "https://token-plan-ams.xiaomimimo.com/v1" } },
  { id: "ant-ling", title: "Ant Ling", kinds: ["language"], keyUrl: "https://platform.ant-ling.com", pi: { provider: "ant-ling", env: "ANT_LING_API_KEY", api: "openai-completions", defaultUrl: "https://api.ant-ling.com/v1" } },
  // OAuth subscriptions and cloud / enterprise platforms handled by Pi's interactive login.
  { id: "github-copilot", title: "GitHub Copilot", kinds: ["language"], keyUrl: "https://github.com/settings/copilot", pi: { provider: "github-copilot", env: "COPILOT_GITHUB_TOKEN", api: "openai-completions", defaultUrl: "https://api.individual.githubcopilot.com", canBaseUrl: false } },
  { id: "openai-codex", title: "OpenAI Codex", kinds: ["language"], pi: { provider: "openai-codex", oauthOnly: true, api: "openai-responses", defaultUrl: "https://chatgpt.com/backend-api", canBaseUrl: false } },
  { id: "google-ai-ultra", title: "Google AI Ultra", kinds: ["language"], pi: { provider: "google-ai-ultra", oauthOnly: true, api: "google-generative-ai", defaultUrl: "https://generativelanguage.googleapis.com/v1beta", canBaseUrl: false } },
  { id: "azure", title: "Azure OpenAI", kinds: ["language"], keyUrl: "https://portal.azure.com", pi: { provider: "azure", env: "AZURE_OPENAI_API_KEY", api: "openai-responses", defaultUrl: "", requiresBaseUrl: true } },
  { id: "amazon-bedrock", title: "Amazon Bedrock", kinds: ["language"], keyUrl: "https://console.aws.amazon.com/bedrock", pi: { provider: "amazon-bedrock", env: "AWS_BEARER_TOKEN_BEDROCK", api: "openai-completions", defaultUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", canBaseUrl: false, multiStepApiKey: true } },
  { id: "google-vertex", title: "Google Vertex AI", kinds: ["language"], keyUrl: "https://console.cloud.google.com/vertex-ai", pi: { provider: "google-vertex", env: "GOOGLE_CLOUD_API_KEY", api: "google-generative-ai", defaultUrl: "", canBaseUrl: false, multiStepApiKey: true } },
  { id: "cloudflare-ai-gateway", title: "Cloudflare AI Gateway", kinds: ["language"], keyUrl: "https://dash.cloudflare.com", gateway: true, pi: { provider: "cloudflare-ai-gateway", env: "CLOUDFLARE_API_KEY", noEnvClear: true, api: "openai-completions", defaultUrl: "", canBaseUrl: false, multiStepApiKey: true } },
  { id: "cloudflare-workers-ai", title: "Cloudflare Workers AI", kinds: ["language"], keyUrl: "https://dash.cloudflare.com", pi: { provider: "cloudflare-workers-ai", env: "CLOUDFLARE_API_KEY", noEnvClear: true, api: "openai-completions", defaultUrl: "", canBaseUrl: false, multiStepApiKey: true } },
];

/** Official media provider plugins that ship bundled as offline seeds while also publishing independent market updates. */
export const SEEDED_PROVIDER_PLUGINS: ReadonlySet<string> = new Set(PROVIDERS.flatMap((provider) => (provider.plugin ? [provider.plugin.name] : [])));

/** The provider whose key a plugin's secret is, when it is one. */
export function sharedProvider(plugin: string, secret: string): ProviderSpec | undefined {
  return PROVIDERS.find((provider) => provider.plugin?.name === plugin && provider.plugin.secret === secret);
}

/** Canonical signed market source for an official plugin. */
export const officialMarketSource = (plugin: string) => `market:ohmygame/${plugin}`;

/** True only when `source` identifies the shipped official seed or its signed `ohmygame/<name>` market release. */
export function isOfficialSource(plugin: string, source: string | undefined): boolean {
  return source === plugin || source?.toLowerCase() === officialMarketSource(plugin).toLowerCase();
}

/**
 * Resolves the shared vendor provider for `plugin`/`secret` only when the plugin comes from an official source and
 * its declared `hosts` stay strictly within the approved hosts for that credential (`approvedHosts` defaults to the
 * engine-declared hosts on `PROVIDERS`).
 */
export function officialSharedProvider(
  plugin: string,
  secret: string,
  source: string | undefined,
  hosts?: readonly string[],
  approvedHosts?: readonly string[],
): ProviderSpec | undefined {
  const provider = sharedProvider(plugin, secret);
  if (!provider?.plugin || !isOfficialSource(plugin, source)) return undefined;
  if (hosts) {
    const approved = new Set((approvedHosts ?? provider.plugin.hosts).map((host) => host.toLowerCase()));
    if (!hosts.length || hosts.some((host) => !approved.has(host.toLowerCase()))) return undefined;
  }
  return provider;
}
