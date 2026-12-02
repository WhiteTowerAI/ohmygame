// What a plugin is to the person: a model service, an agent, an engine or
// platform, or tools for making the game. The Plugins page, Settings and the
// composer's @ menu all sort plugins this way, from what the manifest adds
// rather than the categories its author picks, so a plugin that only adds
// model providers is never listed among art tools.

/** In the order the Plugins page lists them. */
export const PLUGIN_ROLES = ["engines", "agents", "models", "tools"] as const;
export type PluginRole = (typeof PLUGIN_ROLES)[number];

/** What decides a plugin's roles. */
export interface PluginRoleFacts {
  /** How many of each `contributes` list its manifest adds, as the market's `adds` counts them; zero is none. */
  adds: Readonly<Record<string, number | undefined>>;
  categories?: readonly string[];
}

/** Lists that only serve the others: settings for them, and the inputs a project type plays with. */
const SUPPORTING = new Set(["settings", "inputMaps"]);

/**
 * A plugin's roles, in `PLUGIN_ROLES` order. One that adds model providers is a
 * model service and one that adds agents is an agent; a plugin can be both,
 * as a coding agent with its own models is. One that adds a project type, or
 * says it is an engine, is an engine or platform, and its tools and Skills are
 * part of that. Anything else is a tool, including what adds nothing yet.
 */
export function pluginRoles({ adds, categories = [] }: PluginRoleFacts): PluginRole[] {
  const has = (key: string) => (adds[key] ?? 0) > 0;
  const engine = has("projectTypes") || categories.includes("engine");
  const rest = Object.keys(adds).some((key) => has(key) && !SUPPORTING.has(key) && key !== "providers" && key !== "agents" && key !== "projectTypes");
  const roles = new Set<PluginRole>();
  if (engine) roles.add("engines");
  if (has("agents")) roles.add("agents");
  if (has("providers")) roles.add("models");
  if (!engine && (rest || !roles.size)) roles.add("tools");
  return PLUGIN_ROLES.filter((role) => roles.has(role));
}

/** How many of each list a manifest's `contributes` adds, as the market counts them; a single value is one. */
export function manifestAdds(contributes: Readonly<Record<string, unknown>> | undefined): Record<string, number> {
  return Object.fromEntries(Object.entries(contributes ?? {}).map(([key, value]) => [key, Array.isArray(value) ? value.length : value ? 1 : 0]));
}

/**
 * A model service is a gateway when it serves many companies' models through
 * one key, as fal and SiliconFlow do; otherwise it serves a company's own
 * models, or ones the person runs. Only the plugin can say which.
 */
export const isGatewayPlugin = (categories: readonly string[] | undefined): boolean => Boolean(categories?.includes("gateway"));
