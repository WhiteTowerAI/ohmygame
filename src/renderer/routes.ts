import type { ProjectType, ProviderCapability } from "../shared/contracts.js";
import { isProjectType } from "../shared/project-runtime.js";
import type { SkillScope } from "../shared/skills.js";

export type SidebarPage =
  | "home"
  | "projects"
  | "skills"
  | "plugins"
  | "community";

export type SettingsSection = "general" | "account" | "billing" | "appearance" | "providers" | "agents" | "web-search" | "network" | "connections" | "mcp-server" | "about";
export type AppNavigationTarget = SidebarPage | "settings";
export type ProjectSort = "updated" | "name";
export interface ProjectListFilters {
  projectType?: ProjectType;
  query?: string;
  sort?: ProjectSort;
}
type SidebarRoutePage = Exclude<SidebarPage, "community" | "projects" | "plugins" | "skills">;

export const DEFAULT_SETTINGS_SECTION: SettingsSection = "general";

const SIDEBAR_PAGES = new Set<SidebarRoutePage>(["home"]);

export type AppRoute =
  | { page: SidebarRoutePage }
  | ({ page: "projects" } & ProjectListFilters)
  | { page: "community" }
  | { page: "community-profile"; authorId: string }
  /** `section` opens Discover at that section, as a link from where such plugins are used does. */
  | { page: "plugins"; pluginId?: string; section?: PluginsSection; tab?: PluginsTab }
  /** `kind` opens Providers filtered to providers that make it. */
  | { page: "settings"; section: SettingsSection; agent?: string; kind?: ProviderCapability }
  /** `skill` opens an installed Skill's page; `project` is the project a project's own Skill is in. */
  | { page: "skills"; skill?: SkillRoute; tab?: SkillsTab }
  | { page: "plugin-builder"; sessionId: string; conversationId?: string }
  | { page: "game"; gameId: string }
  | { page: "project"; projectId: string; conversationId?: string; view?: "design" };

export function parseAppRoute(hash: string): AppRoute {
  if (hash === "#/" || hash === "") return { page: "home" };
  const builderMatch = /^#\/plugins\/builder\/([0-9a-f-]{36})(?:\/conversations\/([^/]+))?$/.exec(hash);
  if (builderMatch?.[1]) return { page: "plugin-builder", sessionId: builderMatch[1], ...(builderMatch[2] ? { conversationId: decodeURIComponent(builderMatch[2]) } : {}) };
  const sectionMatch = /^#\/plugins\?section=([a-z0-9-]+)$/.exec(hash);
  const section = sectionMatch?.[1] && (OLD_PLUGINS_SECTIONS[sectionMatch[1]] ?? sectionMatch[1]);
  if (section && (PLUGINS_SECTIONS as readonly string[]).includes(section)) {
    return { page: "plugins", section: section as PluginsSection };
  }
  // compat: since beta.5.12, remove from beta.7 and 2027-01-28. `adds=projectType` was Discover filtered to project types.
  if (/^#\/plugins\?adds=projectType$/.test(hash)) return { page: "plugins", section: "engine" };
  const tabMatch = /^#\/plugins\?tab=(installed|discover|mine)$/.exec(hash);
  if (tabMatch?.[1]) return { page: "plugins", tab: tabMatch[1] as PluginsTab };
  const pluginMatch = /^#\/(?:settings\/)?plugins(?:\/([^/?]+)(?:\?tab=(installed|mine))?)?$/.exec(hash);
  if (pluginMatch) {
    try {
      return { page: "plugins", ...(pluginMatch[1] ? { pluginId: decodeURIComponent(pluginMatch[1]) } : {}),
        ...(pluginMatch[2] ? { tab: pluginMatch[2] as "installed" | "mine" } : {}) };
    } catch {
      return { page: "plugins" };
    }
  }
  const skillsTab = /^#\/skills\?tab=(discover|installed)$/.exec(hash)?.[1];
  if (skillsTab) return { page: "skills", tab: skillsTab as SkillsTab };
  const skillsMatch = /^#\/skills(?:\/(global|project)\/([a-z0-9-]+))?(?:\?project=([^&#]+))?$/.exec(hash);
  if (skillsMatch) {
    const [, scope, name, project] = skillsMatch;
    if (!scope || !name) return { page: "skills" };
    if (scope === "project" && !project) return { page: "skills" };
    try {
      return { page: "skills", skill: { scope: scope as SkillScope, name, ...(scope === "project" ? { project: decodeURIComponent(project!) } : {}) } };
    } catch {
      return { page: "skills" };
    }
  }
  const settingsMatch = /^#\/settings(?:\/(general|account|billing|appearance|providers|agents|web-search|network|connections|mcp-server|about))?$/.exec(hash);
  // compat: since beta.5.14, remove from beta.7 and 2027-01-04. Usage moved into Account.
  if (hash === "#/settings/usage") return { page: "settings", section: "account" };
  if (settingsMatch) return { page: "settings", section: (settingsMatch[1] as SettingsSection | undefined) ?? DEFAULT_SETTINGS_SECTION };
  const providersMatch = /^#\/settings\/providers\?kind=(language|image|video|3d|audio)$/.exec(hash);
  if (providersMatch?.[1]) return { page: "settings", section: "providers", kind: providersMatch[1] as ProviderCapability };
  // Every agent, OhMyGame's own included, has its own settings page.
  const agentMatch = /^#\/settings\/agents\/([a-z0-9.-]+)$/.exec(hash);
  if (agentMatch?.[1]) return { page: "settings", section: "agents", agent: agentMatch[1] };
  const communityMatch = /^#\/community(?:\/games)?$/.exec(hash);
  if (communityMatch) return { page: "community" };
  const profileMatch = /^#\/community\/creators\/([^/]+)$/.exec(hash);
  if (profileMatch?.[1]) {
    try { return { page: "community-profile", authorId: decodeURIComponent(profileMatch[1]) }; }
    catch { return { page: "home" }; }
  }
  const projectsMatch = /^#\/projects(?:\?([^#]*))?$/.exec(hash);
  if (projectsMatch) {
    const params = new URLSearchParams(projectsMatch[1]);
    const projectType = params.get("type");
    const query = params.get("q");
    const sort = params.get("sort");
    return {
      page: "projects",
      ...(isProjectType(projectType) ? { projectType } : {}),
      ...(query ? { query } : {}),
      ...(sort === "name" ? { sort } : {}),
    };
  }
  const sidebarMatch = /^#\/([^/]+)$/.exec(hash);
  if (sidebarMatch?.[1] && SIDEBAR_PAGES.has(sidebarMatch[1] as SidebarRoutePage)) {
    return { page: sidebarMatch[1] as SidebarRoutePage };
  }
  const gameMatch = /^#\/community\/games\/([^/]+)$/.exec(hash);
  if (gameMatch?.[1]) {
    try {
      return { page: "game", gameId: decodeURIComponent(gameMatch[1]) };
    } catch {
      return { page: "home" };
    }
  }
  const designMatch = /^#\/projects\/([^/]+)(?:\/conversations\/([^/]+))?\/design$/.exec(hash);
  const conversationMatch = /^#\/projects\/([^/]+)\/conversations\/([^/]+)$/.exec(hash);
  const projectMatch = /^#\/projects\/([^/]+)$/.exec(hash);
  const match = designMatch ?? conversationMatch ?? projectMatch;
  if (!match?.[1]) return { page: "home" };
  try {
    const encodedConversationId = designMatch?.[2] ?? conversationMatch?.[2];
    return {
      page: "project",
      projectId: decodeURIComponent(match[1]),
      ...(encodedConversationId ? { conversationId: decodeURIComponent(encodedConversationId) } : {}),
      ...(designMatch ? { view: "design" as const } : {}),
    };
  } catch {
    return { page: "home" };
  }
}

export function sidebarHash(page: SidebarPage): string {
  if (page === "home") return "#/";
  return page === "community" ? communityHash() : `#/${page}`;
}

export function settingsHash(section: SettingsSection, agent?: string): string {
  return agent && section === "agents" ? `#/settings/agents/${agent}` : `#/settings/${section}`;
}

/** Providers, filtered to the providers that make `kind`. */
export function providersHash(kind?: ProviderCapability): string {
  return `#/settings/providers${kind ? `?kind=${kind}` : ""}`;
}

export function projectsHash({ projectType, query, sort }: ProjectListFilters = {}): string {
  const params = new URLSearchParams();
  if (projectType) params.set("type", projectType);
  if (query) params.set("q", query);
  if (sort === "name") params.set("sort", sort);
  return `#/projects${params.size ? `?${params}` : ""}`;
}

export interface SkillRoute {
  scope: SkillScope;
  name: string;
  project?: string;
}

/** The Skills page, or one installed Skill's page. */
/** The Skills page's tabs: the market's Skills, and those installed. */
export type SkillsTab = "discover" | "installed";

export function skillsTabHash(tab: SkillsTab): string {
  return `#/skills?tab=${tab}`;
}

export function skillsHash(skill?: SkillRoute): string {
  if (!skill) return "#/skills";
  return `#/skills/${skill.scope}/${skill.name}${skill.scope === "project" && skill.project ? `?project=${encodeURIComponent(skill.project)}` : ""}`;
}

export function pluginHash(pluginId?: string, tab?: PluginListTab): string {
  return `#/plugins${pluginId ? `/${encodeURIComponent(pluginId)}` : ""}${tab ? `?tab=${tab}` : ""}`;
}

/** The Plugins page's tabs: what there is to get, what is installed, and the person's own plugins and drafts. */
export type PluginsTab = "installed" | "discover" | "mine";
/** The tabs that list plugins beside a page. */
export type PluginListTab = Exclude<PluginsTab, "discover">;

export function pluginsTabHash(tab: PluginsTab): string {
  return `#/plugins?tab=${tab}`;
}

/** Discover's groups and their sections (`GROUPS` in `plugin-discover.tsx`). */
export const PLUGINS_SECTIONS = [
  "featured", "engine", "agent",
  "models", "models-gateway", "models-language", "models-image", "models-video", "models-audio", "models-3d",
  "create", "create-art", "create-3d", "create-audio", "create-video", "create-design", "create-story", "create-templates",
  "ship", "ship-testing", "ship-publishing", "ship-online",
  "connect", "connect-workflow", "connect-integration",
  "more", "more-theme", "more-learning", "other",
] as const;
export type PluginsSection = (typeof PLUGINS_SECTIONS)[number];

// compat: since beta.5.13, remove from beta.7 and 2027-01-02. Sections Discover had before its groups, and where they went.
const OLD_PLUGINS_SECTIONS: Readonly<Record<string, PluginsSection>> = {
  image: "models-image", audio: "models-audio", "3d": "models-3d", video: "models-video", design: "create-design",
};

/** Discover, scrolled to one of its sections. */
export function pluginsSectionHash(section: PluginsSection): string {
  return `#/plugins?section=${section}`;
}

export function pluginBuilderHash(sessionId: string, conversationId?: string): string {
  return `#/plugins/builder/${encodeURIComponent(sessionId)}${conversationId ? `/conversations/${encodeURIComponent(conversationId)}` : ""}`;
}

export function projectHash(projectId: string, view?: "design"): string {
  return `#/projects/${encodeURIComponent(projectId)}${view ? "/design" : ""}`;
}

export function createdProjectView(type: ProjectType | undefined): "design" | undefined {
  return type === "general" ? "design" : undefined;
}

export function conversationHash(projectId: string, conversationId: string, view?: "design"): string {
  return `${projectHash(projectId)}/conversations/${encodeURIComponent(conversationId)}${view ? "/design" : ""}`;
}

export function gameHash(gameId: string): string {
  return `#/community/games/${encodeURIComponent(gameId)}`;
}

export function communityHash(): string {
  return "#/community/games";
}

export function communityProfileHash(authorId: string): string {
  return `#/community/creators/${encodeURIComponent(authorId)}`;
}
