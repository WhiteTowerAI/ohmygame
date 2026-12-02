import type { ProviderSummary } from "../shared/contracts.js";

/** Providers listed ahead of the rest in Settings and first-run setup, in display order. */
const POPULAR_PROVIDER_IDS = [
  "openai",
  "anthropic",
  "openrouter",
  "google",
  "deepseek",
  "meshy",
  "tripo",
];

/** Built-in providers that serve many companies' models through one key, OpenRouter first. */
const GATEWAY_PROVIDER_IDS = ["openrouter", "vercel-ai-gateway", "cloudflare-ai-gateway", "opencode", "opencode-go"];

/** A gateway: a built-in one, a custom gateway connection, or a plugin's with the `gateway` category. */
export const isGatewayProvider = (provider: Pick<ProviderSummary, "id" | "preset" | "plugin">): boolean =>
  GATEWAY_PROVIDER_IDS.includes(provider.id) || provider.preset === "gateway" || Boolean(provider.plugin?.gateway);

/** Gateways in their order: the built-in ones as listed, then the rest as they came. */
export function sortGateways<T extends Pick<ProviderSummary, "id">>(providers: readonly T[]): T[] {
  const rank = (provider: T) => {
    const index = GATEWAY_PROVIDER_IDS.indexOf(provider.id);
    return index < 0 ? GATEWAY_PROVIDER_IDS.length : index;
  };
  return [...providers].sort((first, second) => rank(first) - rank(second));
}

export interface ProviderGroups {
  /** Every working connection, including free cloud and local services. */
  connected: ProviderSummary[];
  free: ProviderSummary[];
  popular: ProviderSummary[];
  local: ProviderSummary[];
  more: ProviderSummary[];
}

/** Splits providers into the groups both provider lists show, keeping each group's order stable. */
export function groupProviders(
  providers: readonly ProviderSummary[],
  {
    isConnected,
    isFree,
    isLocal,
  }: {
    isConnected: (provider: ProviderSummary) => boolean;
    isFree: (provider: ProviderSummary) => boolean;
    isLocal: (provider: ProviderSummary) => boolean;
  },
): ProviderGroups {
  const connected = providers.filter(isConnected);
  const remaining = providers.filter((provider) => !isConnected(provider));
  const free = remaining.filter(isFree);
  const local = remaining.filter(
    (provider) => !isFree(provider) && isLocal(provider),
  );
  const rest = remaining.filter(
    (provider) => !isFree(provider) && !isLocal(provider),
  );
  const popular = rest
    .filter((provider) => POPULAR_PROVIDER_IDS.includes(provider.id))
    .sort(
      (first, second) =>
        POPULAR_PROVIDER_IDS.indexOf(first.id) -
        POPULAR_PROVIDER_IDS.indexOf(second.id),
    );
  const more = rest.filter((provider) => !popular.includes(provider));
  return { connected, free, popular, local, more };
}
