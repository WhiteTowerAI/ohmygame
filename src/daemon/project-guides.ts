/** On-demand authoring contracts, available without changing workspace files. */
export const PROJECT_GUIDES = {
  plugins: `Project plugins live in .ohmygame/plugins/<publisher>/<name>/ and override an installed plugin of the same id for this project only (sharing its settings, secrets, and data; app-wide providers, agents, and sessions are ignored). Toggle off in ohmygame.json with "<id>": false; delete the folder to revert, or re-run fork_plugin to reset from the installed version.
- Customize an installed plugin: call fork_plugin({ id }), then edit the copy under .ohmygame/plugins/ (never edit global installations).
- Author a project-only plugin: create .ohmygame/plugins/project/<name>/.ohmygame-plugin/plugin.json (kebab-case name; no icon or approval needed; reloads automatically on save):
\`\`\`json
{"id":"project/level-notes","version":"0.1.0","engines":{"ohmygame-api":"^2.37.0"},"displayName":"Level notes","description":"Notes beside each level.","capabilities":{"project.files":"read"},"contributes":{"panels":[{"id":"main","title":"Level notes","area":"right","entry":"./ui/panel.html"}],"skills":"./skills/"}}
\`\`\`
- Skills: skills/<name>/SKILL.md with YAML name and description frontmatter.
- Panels: area is right | left | center | bottom. Request only needed capabilities ("project.files": "read" | "write", boolean composer | project.selection | project.history | project.usage, "network": ["api.example.com"]). Link /_ohmygame/plugin-ui.css and load an external module importing { connect } from "/_ohmygame/plugin-ui.js" (inline scripts are blocked). const host = await connect() exposes host.files and host.request("net.fetch", { url, method, headers, body }) (HTTPS, cookie-free, unfollowed redirects, text body). Uncaught page errors log to .ohmygame/local/plugin-errors/<publisher>__<name>.log.
- Legacy .ohmygame/panels/ no longer load; when asked, migrate them to project/<name> plugins (move page to ui/, panel.json fields to plugin.json, net hosts to capabilities.network).`,
} as const;
