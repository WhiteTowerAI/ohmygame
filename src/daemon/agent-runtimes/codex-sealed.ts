/**
 * Codex's features that give a thread tools or run the person's own code:
 * shell, code mode, subagents, plugins and apps, browser and computer use,
 * image viewing, worktrees and hooks. Codex ignores names it doesn't know.
 */
const TOOL_FEATURES = [
  "shell_tool", "unified_exec", "shell_snapshot", "multi_agent", "code_mode", "code_mode_host", "plugins", "apps",
  "remote_plugin", "browser_use", "browser_use_external",
  "browser_use_full_cdp_access", "in_app_browser", "computer_use",
  "in_app_local_automation", "view_image", "worktrees", "goals", "hooks",
  "sleep_tool", "tool_suggest", "skill_search", "skill_mcp_dependency_install",
  "workspace_dependencies",
];

/**
 * Codex settings for a thread that may use none of Codex's own tools: none of
 * its tool features, web search or MCP servers, and no project AGENTS.md. Only
 * the dynamic tools the thread is started with remain.
 * `$CODEX_HOME/AGENTS.md` still applies; no setting leaves it out.
 */
export function sealedCodexConfig(
  configured: Record<string, unknown> | undefined,
  { imageGeneration = false }: { imageGeneration?: boolean } = {},
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    ...Object.fromEntries(TOOL_FEATURES.map((name) => [`features.${name}`, false])),
    "features.image_generation": imageGeneration,
    // A table in newer Codex, where a plain false is not read.
    "features.multi_agent_v2.enabled": false,
    "agents_md.max_total": 0,
    "skills.include_instructions": false,
    developer_instructions: "",
    web_search: "disabled",
    notify: [],
    project_root_markers: [],
  };
  const servers = configured?.mcp_servers;
  if (servers && typeof servers === "object" && !Array.isArray(servers))
    for (const name of Object.keys(servers))
      config[`mcp_servers.${name}.enabled`] = false;
  return config;
}
