import { readFile } from "node:fs/promises";
import path from "node:path";
import { PLUGIN_HOST_API_VERSION, PluginManifestV2Schema } from "../shared/plugin-manifest.js";
import { pluginPackageFiles, type PluginTemplatePart } from "../shared/plugin-template.js";

// The plugin-creator Skill, which the Plugin Builder and game conversations
// make plugins with. SKILL.md holds what every plugin needs; each part's
// details are a reference the agent reads only when the plugin has that part.
// The examples come from the template `npm create ohmygame-plugin` writes, the
// field list from the manifest's schema and the page APIs from @ohmygame/plugin-ui,
// so none of them can fall behind what the app takes.

const SKILL = `---
name: plugin-creator
description: Creates or changes an OhMyGame plugin, such as Skills, a panel, commands, agent tools or an MCP service, then checks it and hands it over to install. Use when the person asks for a plugin, or for a Skill, panel, tool or integration they want to keep for their projects.
---

# OhMyGame plugin creator

An OhMyGame plugin is a folder with \`.ohmygame-plugin/plugin.json\` and the files it names. It is not a plugin or Skill for Claude Code, Codex or another coding agent: write it only in its folder in the workspace, never in an agent's own settings or Skills folders.

Read existing files before changing them. Make the smallest plugin that does what the person asked, and keep the parts and services they chose.

## Parts

Use only the parts the request needs, and read a part's reference before writing it:

- Guidance or a workflow for the agent: Skills. Read [references/skills.md](references/skills.md).
- A page in the project's workspace: \`contributes.panels\`. Read [references/panels.md](references/panels.md).
- A tool the agent calls, a command that runs code, or code that hears project events: native code. Read [references/native.md](references/native.md).
- An existing MCP service: \`contributes.mcpServers\`. Read [references/mcp.md](references/mcp.md).
- A kind of project with its own template: \`contributes.projectTypes\`. Read [references/project-types.md](references/project-types.md).
- A menu, toolbar or slash entry: \`contributes.commands\`. A command can send a prompt, call a tool, open a panel or the plugin's settings, open a link, or run native code.
- Anything else the manifest takes, such as \`themes\`, \`canvasNodes\`, \`canvasPresets\`, \`assetSources\`, \`previewDevices\`, \`previewFilters\`, \`inputMaps\`, \`providers\`, \`agents\` or \`settings\`: its section in [references/manifest.md](references/manifest.md), the JSON Schema the app checks every field against.

## Manifest

- \`id\` is \`personal/<name>\`, kebab-case. \`version\` is semver; raise it for each release. \`engines\` is \`{"ohmygame-api": "^${PLUGIN_HOST_API_VERSION}"}\`.
- \`displayName\` and \`description\` say what it does for the person. Give \`examples\`: one to three prompts, in the person's language, that try what it adds in a project; once it is installed, the person tries it with the first. Add \`longDescription\`, \`categories\`, \`appliesTo\` or \`icon\` only when they help.
- \`icon\` is a PNG, WebP or static SVG in the package, up to 1 MB and 2048 × 2048, such as \`"./assets/icon.svg"\`. Prefer a product's own logo, and keep pixel art as PNG. An SVG needs a \`viewBox\` and no scripts, styles, embedded images or outside resources. Record where an image came from and its terms.
- \`capabilities\` lists all the plugin asks for; ask for no more than its parts use. A plugin that only adds Skills, with no capabilities or configuration, applies by itself to every project \`appliesTo\` names, or to all of them. Any other plugin is turned on per project, and the person approves what it asks for. For an engine, tool or platform only some projects use, add \`activation\`: \`{"files": ["<a file only those projects have>"]}\` turns it on in projects whose folder has one, and \`"project"\` leaves it to the person per project.
- \`configuration\` holds settings the person fills in on the plugin's page: fields with camelCase ids, each with \`type\` (text, secret, path, boolean or select), \`title\`, and maybe \`description\`, \`required\`, \`options\` (select) or \`default\` (not for a secret). Native code reads them, and \`\${config.<id>}\` puts one in an MCP server's \`args\`, \`env\` or \`headers\`. A secret needs \`capabilities.secrets\`. Never write credentials into files or ask for them in chat.
- Paths are relative to the package. Never use absolute paths, remote URLs or this workspace's own paths.

## Check and hand over

1. Check the folder with the tool this conversation has: \`plugin_manage\` with action \`prepare\` in the Plugin Builder, or \`install_plugin\` anywhere else. Both check it as the app does when it is added.
2. Fix every error it reports and check again until it passes.
3. The check covers the package, not what it does. Try what you can and say what you couldn't. In the Plugin Builder, panels run in its preview, \`plugin_manage run\` runs native code and \`plugin_manage test\` an MCP server; elsewhere, try a script or a server yourself.

When changing a plugin, keep its id, its configuration field ids and types, and an icon the person chose.

Finish with what the plugin adds, what you checked, and what the person still has to do, such as installing it, filling in its settings or trying it in a project. In the Plugin Builder, Install and then Try in a project in the Overview do that: a project that suits it, or a new one, gets it turned on and a conversation with its first example.
`;

const SKILLS = `# Skills

\`contributes.skills\` is \`"./skills/"\`, and each Skill is \`skills/<name>/SKILL.md\` with YAML frontmatter: \`name\`, the same as its folder (lowercase letters, digits and hyphens), and \`description\`.

- The agent sees only the description until it loads the Skill, so say in the third person what the Skill does and when to use it.
- Write only what the agent wouldn't know by itself: the person's conventions, the steps that must stay fixed, what goes wrong. Leave out what any capable agent already does.
- Keep SKILL.md short. Put details needed only sometimes in files beside it, such as \`references/<topic>.md\`, linked from where they apply and no deeper than one level.
- Add a script for a step that must run the same way every time, and assets only when the result uses them.
- Skills run in game projects with the app's own tools, such as image generation where it is set up. Don't bundle replacements for them.
`;

const PANELS = `# Panels

A panel is a page of the package that the app shows in a project's workspace, in \`area\` left, center, right or bottom. Its tab shows the plugin's \`icon\`, which a plugin with panels needs. Set \`"ui": {"major": 1}\` to use the app's components.

- The page loads only its own package's files and the app's: no inline scripts and no scripts from other sites, so its code goes in a module file beside it.
- \`fetch\` reads only its own plugin's files in its panels' folders or \`assets/\`, such as \`await fetch(new URL("./presets.json", import.meta.url))\` for a page in \`ui/\`; a page at the package's root has only \`assets/\`. Everything else, the network, the manifest, native code and the project's modules (import those with \`host.modules.import\`), is blocked. To reach a host listed in \`capabilities.network\`, use \`host.request("net.fetch", { url, method, headers, body })\`: HTTPS without cookies, redirects returned rather than followed, and a text body. A native command can fetch too (see [native.md](native.md)).
- It has no browser storage. \`host.request("storage.get")\` and \`"storage.set"\` keep its small values in the project.
- \`<link rel="stylesheet" href="/_ohmygame/plugin-ui.css">\` gives it the app's look, and \`/_ohmygame/ui/1/index.js\` the components, such as \`omg-page\`, \`omg-section\`, \`omg-list\`, \`omg-button\` and \`omg-command-button\`. [page-components.d.ts](page-components.d.ts) lists each one's attributes.
- \`connect()\` from \`/_ohmygame/plugin-ui.js\` gives the page \`host\`: \`host.request\`, \`host.files\` and events. [page-api.d.ts](page-api.d.ts) has all of them; the capability each needs, such as \`project.files\`, goes in \`capabilities\`.
- A page's file changes are refused while an agent works, except writes and deletes under the manifest's \`projectFiles\`: those wait and land once it's done, and the page reads them back meanwhile. Keep what a panel saves in its own folder, such as \`"projectFiles": ["./my-plugin/"]\`.
- A command with \`run: {"openPanel": "<panel id>"}\` and the \`project.menu\` slot opens it from the project's menu, as in the example. Commands with the \`panel.toolbar\` slot show in the panel's toolbar.
- To open a panel at a place, such as one effect, give it a \`state\` (small JSON): \`"run": {"openPanel": "main", "state": {...}}\`, \`host.panels.open("main", { state })\` from a page, or \`context.panels.open("main", { state })\` from native code. The page reads \`host.opened\` when it loads and listens with \`host.on("open", ({ state }) => …)\` for later ones.

## Panel design

- Start with the shared components in [page-components.d.ts](page-components.d.ts). Basics provide layout, inputs and feedback; composites such as ImagePreview, FilePicker, Tile, Table and Steps cover recurring asset, record and setup tasks. CommandButton integrates manifest commands, progress and errors; use Button when the caller owns execution.
- Organize around the person's task: one clear primary action, related fields together, compact widths for short values. Use sections by default and cards where a separate surface helps; avoid redundant headings, hints and decoration.
- Let spacing show relationships: keep labels and tightly related content 4–8px apart, separate complete fields by 16px and task sections by 24px. Section, Grid and column Stack default to 16px; row Stack stays at 8px. Use \`gap="2"\` for compact column groups and preserve explicit gaps. Use the shared page padding (16px narrow, 24px wide); do not enlarge controls or add nested margins to create hierarchy.
- Keep host typography, spacing, surfaces and control interactions. Express the plugin's identity through its icon, content and \`ui.accent\` (one color or \`{light, dark}\`). Custom layouts and domain visuals such as a timeline or canvas are welcome when the task needs them; use host tokens around them rather than restyling every control.
- A page's forms never submit (its CSP has \`form-action 'none'\`): give buttons click handlers, and read Enter in a field's \`keydown\`.
- Keep business state and command handlers independent of panel visibility. Tools and panel actions should use the same domain operations; keep accessible names, keyboard focus and clear loading, empty, error and success feedback.
- Let the agent use what the panel does through tools the panel answers, rather than a second copy in native code: a tool in \`contributes.tools\` with \`"panel": "<panel id>"\` needs no native entry, and the page answers it with \`host.tools.handle(name, async (input, { signal, progress }) => result)\`, calling the same functions its buttons do. The app shows the panel while it answers; the result is JSON. Keep work that needs no page, such as batch exports, in native tools, which run with no panel open.
- With the \`composer\` capability, \`host.context.set({ label, text })\` says what the person is looking at (the open item, its settings), in a few lines the agent can act on; the composer shows it and messages carry it while the panel shows. Update it as the selection changes and \`host.context.clear()\` when nothing is open.
- With the \`models\` capability, \`host.models.complete({ system, messages: [{ role, text, images }], json, maxTokens, model }, { signal })\` asks the language models the person set up, their coding agents' included, and \`host.models.list()\` says which; keep the conversation in the page and send it each time. It counts toward the person's usage, so ask only when they ask, while the panel shows. [page-api.d.ts](page-api.d.ts) has the limits.
- For a chat in the panel, \`host.assistant.run({ text, system }, { signal, onEvent })\` runs the person's model with the plugin's own tools under their manifest names and keeps the conversation for the panel (\`history()\`, \`clear()\`); draw its \`text\`, \`tool\` and \`tool.result\` events, or draw \`host.assistant.session()\`'s \`state\`, which keeps them as turns with the models to choose from. Each tool call is a change the person can undo. [assistant.md](assistant.md) is a working one, and [page-api.d.ts](page-api.d.ts) has the limits.
- With \`project.files\`, \`"ui": { "projectModules": ["./my-plugin/"] }\` lets the page \`await host.modules.import("my-plugin/effects/burst.js")\`: code the person or the agent keeps in the project, such as effects or presets written as modules. Only \`.js\` and \`.mjs\` files in those folders, never hidden ones; the next import after one changes loads them as they are now. The person is asked to let it run code from each folder.
- With \`capabilities.media\`, \`await host.media.generate({ media: "image", prompt, aspectRatio }, { signal })\` or \`{ media: "audio", prompt, kind: "sound-effect" }\` makes images or audio with the person's models and returns its \`files\` as Blobs, not kept unless the page adds one with \`host.assets.add\`; \`host.media.models("image")\` says which models there are and what each takes. It may cost them, so make only what they ask for, while the panel shows. [page-api.d.ts](page-api.d.ts) has the limits.
- With \`capabilities.library\`, \`await host.assets.add(blob, { name: "burst.png", prompt })\` puts what the page made in the project's assets instead of a download, and resolves with its \`path\`: images, sound, video and 3D models, named with their type.
- Before handover, check the rendered panel in light and dark themes, at a narrow width (about 400px) and its intended workspace size, with its primary flow, failure recovery and keyboard dismissal/focus return. Package checks do not prove visual quality; report any visual or interaction checks you could not perform.

## Preview in the Plugin Builder

After \`plugin_manage prepare\`, the draft's panels show beside the chat as a live preview while it passes its checks, and reload as it changes. Their project is the workspace's \`playground/\` folder, not the draft: put sample files there for a panel that reads or writes project files. Errors a page doesn't catch go to \`plugin_manage logs\`; read them after the person tries the preview. \`plugin_manage preview\` with \`{"panel": "<id>"}\` shows you a screenshot of a panel as the open workspace shows it, in the app's current theme and the panel's current size, when the workspace is open in the desktop app; look at it after each visible change. Its page can run the draft's own commands, its native code included once the person allows that code under Try its code in the Overview; until then such a call is refused, so say so when a panel needs it. Ask the person to look at the preview for what you can't check yourself, such as the other theme or another width.
`;

const ASSISTANT = `# A panel assistant

The app runs the person's model with the plugin's own tools and keeps the conversation; the page draws \`host.assistant.session()\`'s \`state\`. This page uses only the shared components, so it looks like the app; a plugin with a style of its own draws the same state its own way.

- Put \`"models": true\` in \`capabilities\`, and the panel in \`contributes.panels\` as in [panels.md](panels.md). Give the work to tools the panel answers (\`"panel": "<panel id>"\`): the assistant calls the same tools the agent does.
- \`system\` may be a function, called for each message, to say what the panel shows now.
- To let a model that reads images see the work, pass \`images: [{ data: blob }]\` to \`send\`; they go only when \`state.using.images\` is true.
- The Builder's preview has no assistant: install the plugin and open its panel in a project to try it.
- Draw every \`status\`: \`loading\`, \`no-model\` (say to connect a provider or turn on an agent in Settings, and \`load()\` again when the panel gets focus), \`error\` (\`state.error\`, with New chat when \`canClear\`), and \`running\`, when Send stops the run.

### ui/index.html

\`\`\`\`html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css">
    <link rel="stylesheet" href="./style.css">
    <script type="module" src="/_ohmygame/ui/1/index.js"></script>
    <script type="module" src="./main.js"></script>
  </head>
  <body>
    <omg-page heading="Assistant" wide>
      <omg-button slot="actions" id="clear" variant="ghost">New chat</omg-button>
      <omg-stack>
        <div id="turns" role="log" aria-live="polite"></div>
        <omg-status id="status" hidden></omg-status>
        <omg-textarea id="text" rows="3" placeholder="Ask for a change…"></omg-textarea>
        <omg-stack direction="row" align="center">
          <omg-select id="model" aria-label="Model"></omg-select>
          <omg-button id="send" variant="primary">Send</omg-button>
        </omg-stack>
      </omg-stack>
    </omg-page>
  </body>
</html>
\`\`\`\`

### ui/style.css

\`\`\`\`css
#turns { display: flex; flex-direction: column; gap: var(--space-3); }
.user { align-self: flex-end; max-width: 80%; padding: var(--space-2) var(--space-3); border-radius: var(--radius-md); background: var(--color-surface-raised); white-space: pre-wrap; }
.assistant { display: flex; flex-direction: column; align-items: flex-start; gap: var(--space-1); white-space: pre-wrap; }
#model { flex: 1; }
\`\`\`\`

### ui/main.js

\`\`\`\`js
import { connect } from "/_ohmygame/plugin-ui.js";

const host = await connect();
// The app runs the model with this plugin's tools and keeps the conversation; the page draws it.
const chat = host.assistant.session({ system: "You help with this plugin's work. Use its tools, and keep answers short." });
const $ = (id) => document.getElementById(id);
const key = (model) => (model ? JSON.stringify([model.provider, model.id]) : "");

function turn({ role, text, items, stopped, error }) {
  const node = document.createElement("div");
  node.className = role;
  if (role === "user") node.textContent = text;
  else {
    for (const item of items) {
      if (item.kind === "text") node.append(item.text);
      else {
        const step = document.createElement("omg-badge");
        step.setAttribute("tone", !item.done ? "info" : item.error ? "bad" : "good");
        step.textContent = item.name;
        node.append(step);
      }
    }
    if (stopped || error) node.append(error ?? (stopped === "user" ? "Stopped." : "Stopped early."));
  }
  return node;
}

function draw(state) {
  $("turns").replaceChildren(...[...state.turns, ...(state.live ? [state.live] : [])].map(turn));
  const notice = { loading: ["busy", "Loading…"], "no-model": ["warning", "Connect a provider or turn on an agent in Settings."], error: ["bad", state.error] }[state.status]
    ?? (state.error ? ["bad", state.error] : undefined);
  $("status").hidden = !notice;
  if (notice) {
    $("status").setAttribute("tone", notice[0]);
    $("status").textContent = notice[1];
  }
  const fallback = state.models.find((model) => model.default) ?? state.models[0];
  $("model").replaceChildren(new Option(fallback ? \`Default (\${fallback.name})\` : "Default", ""), ...state.models.map((model) => new Option(model.name, key(model))));
  $("model").value = key(state.model);
  $("model").toggleAttribute("disabled", !state.models.length || state.status === "running");
  $("send").textContent = state.status === "running" ? "Stop" : "Send";
  $("send").toggleAttribute("disabled", state.status !== "ready" && state.status !== "running");
  $("clear").toggleAttribute("disabled", !state.canClear);
}

chat.subscribe(draw);
draw(chat.state);
void chat.load();
// A model set up in Settings, or a load that failed, is picked up when the person comes back.
window.addEventListener("focus", () => {
  if (chat.state.status === "no-model" || chat.state.status === "error") void chat.load();
});

$("send").addEventListener("click", () => {
  if (chat.state.status === "running") return chat.stop();
  const text = $("text").value;
  $("text").value = "";
  void chat.send(text);
});
$("model").addEventListener("change", () => {
  const value = $("model").value;
  const [provider, id] = value ? JSON.parse(value) : [];
  void chat.setModel(value ? { provider, id } : undefined);
});
$("clear").addEventListener("click", () => void chat.clear());
\`\`\`\`
`;

const NATIVE = `# Native code

\`entrypoints.native\` names an ES module that exports \`activate(context)\`, and \`capabilities.native\` is \`true\`. It runs in a Node process for each project with the person's own access, and the app warns them about that before it is installed or turned on. Use it only for what the other parts can't do: a tool the agent calls, a command that runs code, a hook, or a request the page can't make.

- \`context.registerTool(name, handler)\`, \`context.registerCommand(id, handler)\` and \`context.registerHook(event, handler)\` register only what the manifest declares: \`contributes.tools\` without a \`panel\` (a panel's page answers those), commands with \`run.native\`, and \`contributes.hooks\`.
- A handler gets \`(input, call)\`. \`call\` has \`signal\`, \`progress(message, { url })\`, \`configuration\` (the plugin's settings) and \`turn\`. It returns a string or a JSON value; a tool's goes to the agent.
- \`context.project?.folder\` is the project's folder and \`context.dataFolder\` one only this plugin uses, kept between projects. \`context.onDispose(fn)\` runs when it stops.
- A tool's \`input\` is a JSON Schema file. A command that never changes the project's files sets \`changesFiles: false\`; one that does can be undone. \`timeoutSeconds\`, up to 3600, is for calls that take long.
- Hooks: \`asset.added\`, \`turn.completed\`, \`build.started\`, \`build.completed\` and \`files.changed\` only hear, and may return \`{ notice, tone }\` to show a toast. \`image.beforeGenerate\` may return a changed \`prompt\`, \`imageModel\`, \`size\`, \`resolution\`, \`aspectRatio\` or \`transparentBackground\`.
- API 2.5: \`tool.beforeCall\` must return \`{ decision: "allow" }\`, or \`{ decision: "deny" | "ask", reason }\` (reason ≤300 characters). It cannot change arguments, has a 10-second timeout, and fails closed. Ask requires one-call approval in an active app conversation. \`tool.afterCall\` observes the call and its status/text (≤8,000 characters), with no result changes. Native agents' own file/shell tools are outside this boundary.
- API 2.5: \`contributes.instructions\` is static plain text (1–8,000 characters), shown in full in review and plugin details, added for active project plugins before the user's own instructions. No file references, interpolation or localized keys.
- API 2.5: native messaging plugins ask for \`capabilities.sessions\` and run in the app host when enabled globally and explicitly granted. Guard \`if (!context.sessions) return\` for project activations. The app host has no \`context.project\`; \`context.configuration\` is its activation snapshot. Return promptly from activate and close connections with onDispose. Configuration changes restart activation; app host crashes reconnect with bounded retries/quarantine.
- \`context.sessions.request({ operation, ... }, { signal? })\`: projects → { projects, truncated }; conversations(projectId) → { conversations, truncated }; create(projectId) → { id }; read(projectId, conversationId) → { messages, truncated, status, needsApproval, cursor }; send(projectId, conversationId, text) → accepted { turnId }; stop(projectId, conversationId) → { stopped }; events(projectId, after?, waitMs?) → { cursor, reset, events }. Text is limited to 32,000 characters, reads to 200 messages/256,000 characters, lists to 500, event waits to 25 seconds. Assistant messages include status and bounded failure details even when text is empty. On reset, re-read and resume from its cursor. No approval API: notify the person to decide in OhMyGame. Sends reject busy/planned conversations and carry plugin attribution. Cancellation does not stop accepted turns; lost acknowledgements are ambiguous, never blindly retry sends/creates. Persist external message deduplication in the plugin's data folder.
- API 2.35: with \`capabilities.models\`, \`context.models.complete(request, { signal })\` and \`context.models.list()\` ask the person's language models, their coding agents' included, as a page's \`host.models\` does, sharing its limits.
- An asset source (\`contributes.assetSources\`) is a tab in the Assets of each project it is on in, and runs in that project, so \`context.project\` is set; \`context.dataFolder\` is shared by every project. Its \`search\` command gets \`{ query, media, cursor }\` and returns \`{ items: [{ id, name, mediaType, thumbnail, author, license, url }], next }\`, with \`thumbnail\` an \`https:\` or \`data:image/…\` URL. Its \`fetch\` command gets \`{ id, mediaType }\`, saves the file in \`context.dataFolder\` and returns \`{ file, name, author, license, url }\` with \`file\` relative to that folder; the app copies the file into the project from there.
- List the hosts the code reaches in \`capabilities.network\` and the programs it runs in \`capabilities.processes\`.

## Try it in the Plugin Builder

After \`plugin_manage prepare\`, \`plugin_manage run\` with input \`{"tool": "<name>", "input": {...}}\`, \`{"command": "<command id>"}\` or \`{"hook": "<event>", "input": <made-up event>}\` runs the draft's code as it is now and returns the result and what it logged. It runs in a host of its own, with the workspace's \`playground/\` folder as \`context.project.folder\` and no settings (\`context.configuration\` is empty until it is installed). The person allows the draft's code once in the Overview, and again when what it asks for changes; if a run says it isn't allowed, ask them to. A hook run here never takes part in this conversation's own tool calls.
`;

const MCP = `# MCP servers

\`contributes.mcpServers\` is a list, and \`tools\` names every tool a server may expose. Use a service that exists, and ask for details only the person knows; never invent an address or a command. For a new tool of the plugin's own, native code (see [native.md](native.md)) is simpler than a server.

- A remote server is \`{"id": "api", "title": "API", "url": "https://service.example/mcp", "tools": ["search"]}\`, with its host in \`capabilities.network\`, such as \`["service.example"]\`.
- A local one runs a command, such as \`{"id": "tool", "title": "Tool", "command": "npx", "args": ["-y", "package@1.2.3"], "tools": ["run"]}\`, with the command in \`capabilities.processes\`. Pin package versions. The example bundles a small server of its own.
- \`\${config.<id>}\` puts a setting in a local server's \`args\` or \`env\`, or a remote one's \`headers\`.
- A service that signs in with OAuth is added in Settings, under MCP Connections, not in a plugin.
- \`plugin_manage\` with action \`test\` and \`server\` tries a server in the Plugin Builder.
`;

const PROJECT_TYPES = `# Project types

\`contributes.projectTypes\` adds a kind of project to the new-project dialog. Its \`template\` folder is copied into each new project; npm leaves \`.gitignore\` out of packages, so name it \`gitignore\` and the app renames it. \`preview\` is \`web\` for a game the app's preview runs, \`web-build\` for one native code builds for the web, or \`native\` for one that runs outside the app.

\`cover\` is the type's picture on its card, shown 2:1 with the name over its left side. To match the app's own types, make it a soft-lit clay diorama of what the type makes: rounded matte shapes, a muted palette with one accent colour, a plain mid-tone background, the subject in the right 60% and no text or logos.

A type without a template, or one that builds or runs its game, needs native code (see [native.md](native.md)): \`context.registerProjectType(id, { createProject, buildWeb, gameUse })\`. \`recognize\`, \`ready\`, \`panels\` and \`gameUse\` are in [manifest.md](manifest.md).
`;

const REFERENCES: Record<string, { notes: string; example?: PluginTemplatePart }> = {
  "skills.md": { notes: SKILLS, example: "skills" },
  "panels.md": { notes: PANELS, example: "panel" },
  "assistant.md": { notes: ASSISTANT },
  "native.md": { notes: NATIVE, example: "native" },
  "mcp.md": { notes: MCP, example: "mcp" },
  "project-types.md": { notes: PROJECT_TYPES, example: "projectType" },
};

/** A working plugin with one part, from the package template. */
function example(part: PluginTemplatePart): string {
  const files = pluginPackageFiles({
    publisher: "personal",
    name: "example",
    displayName: "Example",
    description: "An example plugin.",
    parts: [part],
  });
  const fence = (file: string) => file.endsWith(".json") ? "json" : file.endsWith(".html") || file.endsWith(".svg") ? "html" : file.endsWith(".md") ? "markdown" : "js";
  return [
    "## Example",
    "",
    "A working plugin with only this part. Text such as `%plugin.name%` is looked up in `locales/<language>.json`, such as `locales/zh-CN.json` for Chinese; plain text works too.",
    ...Object.entries(files).filter(([file]) => file !== "locales/zh-CN.json").map(([file, contents]) => `\n### ${file}\n\n\`\`\`\`${fence(file)}\n${contents.trimEnd()}\n\`\`\`\``),
  ].join("\n");
}

/** Each field's JSON Schema under a heading, so a field is found by searching for it. */
function manifestReference(): string {
  const schema = PluginManifestV2Schema as unknown as { properties: Record<string, unknown>; required: string[] };
  const { contributes, ...fields } = schema.properties;
  const sections = [
    ...Object.entries(fields),
    ...Object.entries((contributes as { properties: Record<string, unknown> }).properties).map(([key, value]) => [`contributes.${key}`, value] as const),
  ];
  return [
    "# plugin.json",
    "",
    `The JSON Schema of each field of \`.ohmygame-plugin/plugin.json\`, as the app checks it. Required: ${schema.required.map((field) => `\`${field}\``).join(", ")}. No other fields are allowed. Search for a field's heading, such as \`## contributes.themes\`.`,
    ...sections.map(([field, value]) => `\n## ${field}\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``),
  ].join("\n") + "\n";
}

/**
 * The Skill's files by path inside its folder. The page API references are
 * copied from @ohmygame/plugin-ui; without them the Skill still works.
 */
export async function pluginCreatorSkill(pluginUiDirectory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = { "SKILL.md": SKILL, "references/manifest.md": manifestReference() };
  for (const [name, { notes, example: part }] of Object.entries(REFERENCES))
    files[`references/${name}`] = part ? `${notes}\n${example(part)}\n` : notes;
  const pages = { "references/page-api.d.ts": "index.d.ts", "references/page-components.d.ts": path.join("ui", "1", "index.d.ts") };
  for (const [name, source] of Object.entries(pages)) {
    const contents = await readFile(path.join(pluginUiDirectory, source), "utf8").catch(() => undefined);
    if (contents) files[name] = contents;
  }
  return files;
}
