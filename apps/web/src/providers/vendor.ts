// Maps a provider's id, as an agent or a model id names it, to its maker's icon key (Pi's `minimax-cn` is MiniMax's);
// models served by multi-vendor aggregators (OhMyGame, OpenRouter) to their underlying maker's, falling back to the
// aggregator's own icon when the maker is unknown.

/** Providers that serve models from multiple upstream makers under one roof. */
export const AGGREGATOR_PROVIDERS: ReadonlySet<string> = new Set(["ohmygame", "openrouter"]);

const VENDOR_ALIASES: Readonly<Record<string, string>> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  gemini: "google",
  deepseek: "deepseek",
  moonshot: "moonshot",
  moonshotai: "moonshot",
  "moonshotai-cn": "moonshot",
  minimax: "minimax",
  "minimax-cn": "minimax",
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
  rodin: "hyper3d",
  groq: "groq",
  ollama: "ollama",
  lmstudio: "lmstudio",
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
  [/^grok/i, "xai"],
  [/^(?:mistral|ministral|mixtral|codestral|pixtral|devstral|magistral)/i, "mistral"],
  [/^(?:doubao|seedream|seedance)/i, "volcengine"],
  [/^eleven/i, "elevenlabs"],
  [/^fish/i, "fish-audio"],
  [/^meshy/i, "meshy"],
  [/^tripo/i, "tripo"],
  [/^(?:rodin|gen-\d)/i, "hyper3d"],
];

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  volcengine: "Volcengine",
  minimax: "MiniMax",
  xai: "xAI",
  mistral: "Mistral",
  groq: "Groq",
  moonshot: "Moonshot",
  zhipu: "Zhipu",
  zai: "Z.ai",
  ohmygame: "OhMyGame",
  fal: "fal.ai",
  codex: "Codex",
  elevenlabs: "ElevenLabs",
  "fish-audio": "Fish Audio",
  hyper3d: "Hyper3D",
  meshy: "Meshy",
  tripo: "Tripo",
  ollama: "Ollama",
  lmstudio: "LM Studio",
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
  if (!trimmed) return provider;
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
  return provider;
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
