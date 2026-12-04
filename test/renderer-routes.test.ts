import { describe, expect, it } from "vitest";
import { communityProfileHash, communityHash, conversationHash, DEFAULT_SETTINGS_SECTION, gameHash, parseAppRoute, pluginHash, pluginBuilderHash, pluginsSectionHash, pluginsTabHash, projectHash, projectsHash, providersHash, settingsHash, sidebarHash, skillsHash } from "../src/renderer/routes.js";

describe("renderer routes", () => {
  it("uses Home as the default route", () => {
    expect(parseAppRoute("")).toEqual({ page: "home" });
    expect(parseAppRoute("#/")).toEqual({ page: "home" });
    expect(parseAppRoute("#/unknown")).toEqual({ page: "home" });
    expect(parseAppRoute("#/projects")).toEqual({ page: "projects" });
    expect(sidebarHash("projects")).toBe("#/projects");
    // The studio pages and the Library are gone; their old links open Home.
    for (const page of ["general", "web-game", "interactive-story", "godot", "asset-canvas", "library"]) {
      expect(parseAppRoute(`#/${page}`)).toEqual({ page: "home" });
    }
    expect(sidebarHash("home")).toBe("#/");
    expect(sidebarHash("community")).toBe("#/community/games");
    expect(parseAppRoute("#/community")).toEqual({ page: "community" });
    expect(parseAppRoute("#/community/games")).toEqual({ page: "community" });
    expect(parseAppRoute("#/community/images")).toEqual({ page: "home" });
    expect(communityHash()).toBe("#/community/games");
    expect(parseAppRoute("#/tools")).toEqual({ page: "home" });
  });

  it("opens creator profiles and rejects malformed profile links", () => {
    expect(communityProfileHash("user 1")).toBe("#/community/creators/user%201");
    expect(parseAppRoute(communityProfileHash("user 1"))).toEqual({ page: "community-profile", authorId: "user 1" });
    expect(parseAppRoute("#/community/creators/%")).toEqual({ page: "home" });
  });

  it("opens a Studio's project list with its type selected", () => {
    for (const type of ["general", "web-game", "godot-game", "asset-canvas"] as const) {
      expect(parseAppRoute(projectsHash({ projectType: type }))).toEqual({ page: "projects", projectType: type });
    }
    expect(parseAppRoute(projectsHash())).toEqual({ page: "projects" });
    expect(parseAppRoute("#/projects?type=missing")).toEqual({ page: "projects" });
    expect(parseAppRoute("#/projects?type=%")).toEqual({ page: "projects" });
  });

  it("restores project searches and sorting from the list address", () => {
    const hash = projectsHash({ projectType: "web-game", query: "花园 & Forest?", sort: "name" });
    expect(parseAppRoute(hash)).toEqual({ page: "projects", projectType: "web-game", query: "花园 & Forest?", sort: "name" });
    expect(projectsHash({ query: "", sort: "updated" })).toBe("#/projects");
    expect(parseAppRoute("#/projects?type=missing&q=Garden&sort=missing")).toEqual({ page: "projects", query: "Garden" });
    expect(parseAppRoute("#/projects?q=&sort=updated")).toEqual({ page: "projects" });
  });

  it("opens Skills and an installed Skill's page", () => {
    expect(sidebarHash("skills")).toBe("#/skills");
    expect(parseAppRoute("#/skills")).toEqual({ page: "skills" });
    expect(parseAppRoute(skillsHash({ scope: "global", name: "hit-feel" }))).toEqual({ page: "skills", skill: { scope: "global", name: "hit-feel" } });
    const inProject = { scope: "project" as const, name: "pixel-16", project: "a b" };
    expect(skillsHash(inProject)).toBe("#/skills/project/pixel-16?project=a%20b");
    expect(parseAppRoute(skillsHash(inProject))).toEqual({ page: "skills", skill: inProject });
    // A project's Skill needs its project; a name that isn't a Skill's opens the list.
    expect(parseAppRoute("#/skills/project/pixel-16")).toEqual({ page: "skills" });
    expect(parseAppRoute("#/skills/global/Bad_Name")).toEqual({ page: "home" });
  });

  it("opens plugins from the main navigation and keeps Settings links working", () => {
    expect(pluginHash()).toBe("#/plugins");
    expect(sidebarHash("plugins")).toBe("#/plugins");
    expect(pluginHash("personal:game tools")).toBe("#/plugins/personal%3Agame%20tools");
    expect(parseAppRoute(pluginHash("personal:game tools"))).toEqual({ page: "plugins", pluginId: "personal:game tools" });
    expect(parseAppRoute(pluginHash("acme/maker", "installed"))).toEqual({ page: "plugins", pluginId: "acme/maker", tab: "installed" });
    expect(parseAppRoute("#/plugins/personal%3Agame%20tools")).toEqual({ page: "plugins", pluginId: "personal:game tools" });
    expect(parseAppRoute("#/plugins")).toEqual({ page: "plugins" });
    expect(parseAppRoute("#/settings/plugins")).toEqual({ page: "plugins" });
    // Discover can open at a group or a section; old links open where what they named went.
    expect(parseAppRoute(pluginsSectionHash("agent"))).toEqual({ page: "plugins", section: "agent" });
    expect(parseAppRoute(pluginsSectionHash("models-image"))).toEqual({ page: "plugins", section: "models-image" });
    expect(parseAppRoute("#/plugins?section=image")).toEqual({ page: "plugins", section: "models-image" });
    expect(parseAppRoute("#/plugins?section=unknown")).toEqual({ page: "home" });
    expect(parseAppRoute("#/plugins?adds=projectType")).toEqual({ page: "plugins", section: "engine" });
    expect(parseAppRoute(pluginsTabHash("installed"))).toEqual({ page: "plugins", tab: "installed" });
    // Mine holds the person's own plugins and drafts.
    expect(parseAppRoute("#/plugins?tab=mine")).toEqual({ page: "plugins", tab: "mine" });
    expect(parseAppRoute(pluginHash("personal:notes", "mine"))).toEqual({ page: "plugins", pluginId: "personal:notes", tab: "mine" });
    expect(parseAppRoute("#/plugins?tab=skills")).toEqual({ page: "home" });
    expect(parseAppRoute("#/settings/plugins/personal%3Agame%20tools")).toEqual({ page: "plugins", pluginId: "personal:game tools" });
    expect(parseAppRoute("#/plugins/%")).toEqual({ page: "plugins" });
    expect(parseAppRoute("#/settings/plugins/%")).toEqual({ page: "plugins" });
    expect(parseAppRoute("#/plugins/id/extra")).toEqual({ page: "home" });
    expect(parseAppRoute("#/settings/plugins/id/extra")).toEqual({ page: "home" });
  });

  it("restores a builder workspace without treating it as a plugin or game project", () => {
    const sessionId = "1bf8dbe0-438a-488a-b8ec-299829c79561";
    expect(parseAppRoute(pluginBuilderHash(sessionId))).toEqual({ page: "plugin-builder", sessionId });
    expect(parseAppRoute(pluginBuilderHash(sessionId, "chat-1"))).toEqual({ page: "plugin-builder", sessionId, conversationId: "chat-1" });
    expect(parseAppRoute("#/plugins/builder/%")).toEqual({ page: "home" });
    expect(parseAppRoute(`${pluginBuilderHash(sessionId)}/extra`)).toEqual({ page: "home" });
  });

  it("parses and formats project routes", () => {
    expect(parseAppRoute("#/projects/project%201")).toEqual({ page: "project", projectId: "project 1" });
    expect(parseAppRoute("#/projects/project%201/conversations/chat%201")).toEqual({
      page: "project",
      projectId: "project 1",
      conversationId: "chat 1",
    });
    expect(projectHash("project 1")).toBe("#/projects/project%201");
    expect(conversationHash("project 1", "chat 1")).toBe("#/projects/project%201/conversations/chat%201");
  });

  it("keeps the design view when opening a project or its conversation directly", () => {
    expect(parseAppRoute(projectHash("project 1", "design"))).toEqual({ page: "project", projectId: "project 1", view: "design" });
    expect(parseAppRoute(conversationHash("project 1", "chat 1", "design"))).toEqual({ page: "project", projectId: "project 1", conversationId: "chat 1", view: "design" });
  });

  it("parses and formats Settings routes", () => {
    expect(DEFAULT_SETTINGS_SECTION).toBe("general");
    expect(parseAppRoute("#/settings")).toEqual({ page: "settings", section: "general" });
    for (const section of ["general", "account", "billing", "appearance", "providers", "agents", "web-search", "network", "connections", "mcp-server", "about"] as const) {
      expect(parseAppRoute(`#/settings/${section}`)).toEqual({ page: "settings", section });
      expect(settingsHash(section)).toBe(`#/settings/${section}`);
    }
    // Usage moved into Account; its old link lands there.
    expect(parseAppRoute("#/settings/usage")).toEqual({ page: "settings", section: "account" });
    expect(parseAppRoute("#/settings/agents/claude-code-cli")).toEqual({ page: "settings", section: "agents", agent: "claude-code-cli" });
    expect(parseAppRoute("#/settings/agents/agent.acme.fake-acp.fake")).toEqual({ page: "settings", section: "agents", agent: "agent.acme.fake-acp.fake" });
    expect(settingsHash("agents", "ohmygame")).toBe("#/settings/agents/ohmygame");
    expect(settingsHash("providers", "ohmygame")).toBe("#/settings/providers");
    expect(providersHash("3d")).toBe("#/settings/providers?kind=3d");
    expect(parseAppRoute(providersHash("audio"))).toEqual({ page: "settings", section: "providers", kind: "audio" });
    expect(parseAppRoute("#/settings/providers?kind=music")).toEqual({ page: "home" });
    expect(parseAppRoute("#/settings/notifications")).toEqual({ page: "home" });
    expect(parseAppRoute("#/settings/plans")).toEqual({ page: "home" });
    expect(parseAppRoute("#/settings/unknown")).toEqual({ page: "home" });
  });

  it("parses and formats game routes", () => {
    expect(parseAppRoute("#/community/games/game%201")).toEqual({ page: "game", gameId: "game 1" });
    expect(gameHash("game 1")).toBe("#/community/games/game%201");
  });

  it("rejects malformed project routes", () => {
    expect(parseAppRoute("#/projects/")).toEqual({ page: "home" });
    expect(parseAppRoute("#/projects/one/more")).toEqual({ page: "home" });
    expect(parseAppRoute("#/projects/one/conversations/")).toEqual({ page: "home" });
    expect(parseAppRoute("#/projects/%")).toEqual({ page: "home" });
    expect(parseAppRoute("#/games/")).toEqual({ page: "home" });
    expect(parseAppRoute("#/games/%")).toEqual({ page: "home" });
    expect(parseAppRoute("#/community/games/%")).toEqual({ page: "home" });
    expect(parseAppRoute("#/games")).toEqual({ page: "home" });
    expect(parseAppRoute("#/assets")).toEqual({ page: "home" });
    expect(parseAppRoute("#/community/assets")).toEqual({ page: "home" });
    expect(parseAppRoute("#/playtest/project/extra")).toEqual({ page: "home" });
    expect(parseAppRoute("#/playtest/%")).toEqual({ page: "home" });
  });
});
