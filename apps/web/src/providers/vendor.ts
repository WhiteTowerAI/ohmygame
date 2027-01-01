// Maps a provider's id, as an agent or a model id names it, to its maker's icon key (Pi's `minimax-cn` is MiniMax's);
// models served by multi-vendor aggregators (OhMyGame, OpenRouter) to their underlying maker's, falling back to the
// aggregator's own icon when the maker is unknown.

/** Providers that serve models from multiple upstream makers under one roof. */
export const AGGREGATOR_PROVIDERS: ReadonlySet<string> = new Set([
  "ohmygame",
  "openrouter",
  "vercel-ai-gateway",
  "opencode",
  "opencode-go",
  "cloudflare-ai-gateway",
  "github-copilot",
  "amazon-bedrock",
  "fireworks",
  "together",
  "huggingface",
  "baseten",
  "nvidia",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn",
]);

const VENDOR_ALIASES: Readonly<Record<string, string>> = {
  anthropic: "anthropic",
  openai: "openai",
  "openai-codex": "codex",
  google: "google",
  "google-ai-ultra": "google",
  gemini: "google",
  "google-vertex": "google-vertex",
  "amazon-bedrock": "amazon-bedrock",
  amazon: "amazon-bedrock",
  "ant-ling": "ant-ling",
  azure: "azure",
  baseten: "baseten",
  cerebras: "cerebras",
  cloudflare: "cloudflare",
  "cloudflare-ai-gateway": "cloudflare",
  "cloudflare-workers-ai": "cloudflare",
  deepseek: "deepseek",
  "deepseek-ai": "deepseek",
  fal: "fal",
  fireworks: "fireworks",
  "github-copilot": "github-copilot",
  huggingface: "huggingface",
  "kimi-coding": "kimi-coding",
  lmstudio: "lmstudio",
  meta: "meta",
  "meta-llama": "meta",
  "meta-models": "meta",
  moonshot: "moonshot",
  moonshotai: "moonshot",
  "moonshotai-cn": "moonshot",
  minimax: "minimax",
  "minimax-cn": "minimax",
  minimaxai: "minimax",
  nvidia: "nvidia",
  ollama: "ollama",
  opencode: "opencode",
  "opencode-go": "opencode",
  qwen: "qwen",
  alibaba: "qwen",
  "qwen-token-plan": "qwen",
  "qwen-token-plan-cn": "qwen",
  "qwen-token-plan-individual": "qwen",
  "qwen-token-plan-individual-cn": "qwen",
  together: "together",
  "vercel-ai-gateway": "vercel-ai-gateway",
  xiaomi: "xiaomi",
  "xiaomi-token-plan-cn": "xiaomi",
  "xiaomi-token-plan-sgp": "xiaomi",
  "xiaomi-token-plan-ams": "xiaomi",
  zhipu: "zhipu",
  "zai-coding-cn": "zhipu",
  zai: "zai",
  "z-ai": "zai",
  "z.ai": "zai",
  xai: "xai",
  "x-ai": "xai",
  mistral: "mistral",
  mistralai: "mistral",
  volcengine: "volcengine",
  bytedance: "volcengine",
  "bytedance-seed": "volcengine",
  doubao: "volcengine",
  elevenlabs: "elevenlabs",
  "fish-audio": "fish-audio",
  fishaudio: "fish-audio",
  meshy: "meshy",
  tripo: "tripo",
  tripo3d: "tripo",
  hyper3d: "hyper3d",
  "cloud-hyper3d": "hyper3d",
  rodin: "hyper3d",
  voxa3d: "voxa3d",
  "cloud-voxa3d": "voxa3d",
  groq: "groq",
  "lm-studio": "lmstudio",
};

const BARE_VENDOR_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/^claude\b/i, "anthropic"],
  [/^(?:gpt|chatgpt|o[134](?:[-.]|$)|codex|dall-e|sora)/i, "openai"],
  [/^(?:gemini|gemma|imagen|veo|nano-banana)/i, "google"],
  [/^deepseek/i, "deepseek"],
  [/^(?:kimi|moonshot)/i, "moonshot"],
  [/^(?:minimax|abab|hailuo|speech-0|music-)/i, "minimax"],
  [/^(?:glm|chatglm|cogview|cogvideo)/i, "zhipu"],
  [/^(?:qwen|qwq)/i, "qwen"],
  [/^(?:llama|muse-)/i, "meta"],
  [/^mimo/i, "xiaomi"],
  [/^ling-/i, "ant-ling"],
  [/^nemotron/i, "nvidia"],
  [/^grok/i, "xai"],
  [/^(?:mistral|ministral|mixtral|codestral|pixtral|devstral|magistral)/i, "mistral"],
  [/^(?:doubao|seedream|seedance)/i, "volcengine"],
  [/^eleven/i, "elevenlabs"],
  [/^fish/i, "fish-audio"],
  [/^meshy/i, "meshy"],
  [/^tripo/i, "tripo"],
  [/^(?:rodin|gen-\d)/i, "hyper3d"],
  [/^(?:cloud-)?voxa/i, "voxa3d"],
  [/^fal(?:[-/]|$)/i, "fal"],
];

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  "amazon-bedrock": "Amazon Bedrock",
  "ant-ling": "Ant Ling",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  anthropic: "Anthropic",
  azure: "Azure OpenAI",
  baseten: "Baseten",
  cerebras: "Cerebras",
  cloudflare: "Cloudflare",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  google: "Google",
  "google-ai-ultra": "Google AI Ultra",
  "google-vertex": "Google Vertex AI",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  opencode: "OpenCode Zen",
  "opencode-go": "OpenCode Go",
  "vercel-ai-gateway": "Vercel AI Gateway",
  deepseek: "DeepSeek",
  fireworks: "Fireworks",
  "github-copilot": "GitHub Copilot",
  huggingface: "Hugging Face",
  "kimi-coding": "Kimi For Coding",
  lmstudio: "LM Studio",
  meta: "Meta",
  nvidia: "NVIDIA",
  ollama: "Ollama",
  qwen: "Qwen",
  "qwen-token-plan": "Qwen Token Plan Team",
  "qwen-token-plan-cn": "Qwen Token Plan Team (China)",
  "qwen-token-plan-individual": "Qwen Token Plan Individual",
  "qwen-token-plan-individual-cn": "Qwen Token Plan Individual (China)",
  together: "Together",
  volcengine: "Volcengine",
  minimax: "MiniMax",
  xai: "xAI",
  xiaomi: "Xiaomi",
  "xiaomi-token-plan-cn": "Xiaomi Token Plan (China)",
  "xiaomi-token-plan-sgp": "Xiaomi Token Plan (Singapore)",
  "xiaomi-token-plan-ams": "Xiaomi Token Plan (Amsterdam)",
  mistral: "Mistral",
  groq: "Groq",
  moonshot: "Moonshot",
  zhipu: "Zhipu",
  zai: "Z.ai",
  ohmygame: "OhMyGame",
  fal: "fal.ai",
  codex: "Codex",
  antigravity: "Antigravity",
  elevenlabs: "ElevenLabs",
  "fish-audio": "Fish Audio",
  hyper3d: "Hyper3D",
  meshy: "Meshy",
  tripo: "Tripo",
  voxa3d: "Voxa3D",
  // Regions Pi exposes as separate providers beside the maker's global one.
  "minimax-cn": "MiniMax (China)",
  "moonshotai-cn": "Moonshot (China)",
};

/** The maker's icon key of a provider id: Pi's `moonshotai-cn` and OhMyGame's `moonshot` are both Moonshot's. */
export function vendorOf(provider: string): string {
  return VENDOR_ALIASES[provider] ?? provider;
}

/** Human-readable provider or company name for a provider id. */
export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? PROVIDER_LABELS[vendorOf(provider)] ?? provider;
}

/**
 * The icon key for a model under `provider`: for aggregators (OhMyGame, OpenRouter), resolves the model's own maker
 * from its vendor prefix or model name so Claude/GPT/Gemini show their native marks, falling back to `provider`.
 */
export function modelIconProvider(provider: string, modelId?: string): string {
  if (!modelId || !AGGREGATOR_PROVIDERS.has(provider)) return vendorOf(provider);
  const trimmed = modelId.trim();
  if (!trimmed) return vendorOf(provider);
  const stripped = trimmed.startsWith(`${provider}/`) ? trimmed.slice(provider.length + 1) : trimmed;
  const slash = stripped.indexOf("/");
  if (slash > 0) {
    const alias = VENDOR_ALIASES[stripped.slice(0, slash).toLowerCase()];
    if (alias) return alias;
  }
  const bare = stripped.includes("/") ? stripped.slice(stripped.lastIndexOf("/") + 1) : stripped;
  for (const [pattern, vendor] of BARE_VENDOR_PATTERNS) {
    if (pattern.test(bare)) return vendor;
  }
  return vendorOf(provider);
}

/** Human-readable vendor name for a model: replaces missing or `"Unknown"` metadata with the inferred maker when known. */
export function modelVendorLabel(provider: string, modelId: string, rawVendor?: string): string | undefined {
  const trimmed = rawVendor?.trim();
  if (trimmed && trimmed.toLowerCase() !== "unknown") return trimmed;
  const inferred = modelIconProvider(provider, modelId);
  if (inferred !== vendorOf(provider)) return providerLabel(inferred);
  return undefined;
}

/**
 * Strips redundant namespace prefixes from a model's display name while leaving human-readable labels intact:
 * - Slash-namespaced slugs (no spaces, e.g. `openai/gpt-5.4`, `fal/flux-schnell`) keep only the bare model segment.
 * - Aggregator labels like `Anthropic: Claude Sonnet 4.6` drop the leading `<Vendor>: ` once the row's icon
 *   already identifies that maker.
 */
export function displayModelName(raw: string, options?: { provider?: string; modelId?: string }): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (!/\s/.test(trimmed) && trimmed.includes("/")) {
    const bare = trimmed.slice(trimmed.lastIndexOf("/") + 1);
    if (bare) return bare;
  }
  const colon = trimmed.indexOf(": ");
  const provider = options?.provider;
  if (colon > 0 && provider && AGGREGATOR_PROVIDERS.has(provider)) {
    const prefix = trimmed.slice(0, colon).trim().toLowerCase();
    const compact = prefix.replace(/\s+/g, "");
    const resolved = modelIconProvider(provider, options.modelId);
    if (resolved !== provider && (VENDOR_ALIASES[prefix] === resolved || VENDOR_ALIASES[compact] === resolved || prefix === resolved)) {
      const rest = trimmed.slice(colon + 2).trim();
      if (rest) return rest;
    }
  }
  return trimmed;
}

/** Display name for a media or provider model (`<provider>/<id>` with an optional human `label`). */
export function mediaModelName(model: { name: string; label?: string }): string {
  const slash = model.name.indexOf("/");
  const provider = slash > 0 ? model.name.slice(0, slash) : undefined;
  const raw = model.label?.trim() || (slash > 0 ? model.name.slice(slash + 1) : model.name);
  return displayModelName(raw, { provider, modelId: model.name });
}
