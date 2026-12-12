// What `omg plugin new` writes, and the files a plugin is made of (what `check` measures and `publish` packs).
// As OhMyGame's create-ohmygame-plugin: an entry, and a page and a Skill when asked for.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const titleCase = (name: string) =>
  name
    .split("-")
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");

/** True while a plugin project's manifest still carries the untouched `my-plugin(-N)` scaffold name and placeholder description. */
export function isDefaultScaffold(info: { name: string; displayName?: unknown; description?: unknown }): boolean {
  if (!/^my-plugin(?:-\d+)?$/.test(info.name)) return false;
  const expectedTitle = titleCase(info.name);
  if (info.displayName !== undefined && info.displayName !== expectedTitle) return false;
  return info.description === `What ${expectedTitle} does, in one sentence`;
}

/** The files of a new plugin called `name`, by path. */
export function scaffold(name: string, options: { page: boolean; skill: boolean }): Record<string, string> {
  const prefix = name.replaceAll("-", "_");
  const title = titleCase(name);
  const manifest = {
    name,
    displayName: title,
    version: "0.1.0",
    description: `What ${title} does, in one sentence`,
    entries: "./entries.mjs",
    ...(options.page ? { pages: [{ id: "panel", place: "project", file: "pages/panel.html", title }] } : {}),
    ...(options.skill ? { skills: "skills" } : {}),
  };
  const files: Record<string, string> = {
    "omg-plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "entries.mjs": `// ${title}'s backend entries (set agents: false on entries only pages call; delete entries.mjs and omit "entries" if a panel needs no backend).
export default [
  {
    name: "hello",
    summary: "Say hello to someone",
    risk: "read",
    positional: ["name"],
    input: {
      type: "object",
      properties: { name: { type: "string", description: "Who to greet", default: "world" } },
    },
    // omg plugin check runs these (for entries that only read) and checks their input against the schema.
    examples: [{ input: { name: "Ada" } }],
    async run(input, host) {
      host.progress(\`Greeting \${input.name}\`);
      return { text: \`Hello, \${input.name}!\`, data: { greeted: input.name } };
    },
  },
];
`,
    "README.md": `# ${title}

An OhMyGame plugin.

- \`omg plugin check .\` checks it and runs its entries' examples.
- \`omg plugin dev . --yes\` links this folder in; saving a file loads it again.
- \`omg plugin shot ${name}\` renders light and dark PNGs of its page to inspect.
- \`omg ${name} hello Ada\` runs its entry.
`,
    ".gitignore": "node_modules/\n",
  };
  if (options.page) {
    files["pages/panel.html"] = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
    <script type="module" src="/_ohmygame/ui/1/index.js"></script>
    <script type="module" src="panel.js"></script>
  </head>
  <body>
    <omg-panel>
      <omg-input slot="header" id="who" value="Ada" aria-label="Name"></omg-input>
      <omg-command-button slot="header" id="greet" variant="primary" command="${prefix}_hello" input='{"name":"Ada"}'>Say hello</omg-command-button>
      <omg-status id="said">Not yet</omg-status>
    </omg-panel>
  </body>
</html>
`;
    files["pages/panel.js"] = `// The panel's script. Loading /_ohmygame/ui/1/index.js sets window.omg (omg.call, omg.store, omg.state, ...).
const who = document.getElementById("who");
const greet = document.getElementById("greet");

function show(text) {
  document.getElementById("said").textContent = text;
  omg.state(text);
}

who.addEventListener("input", () => {
  greet.input = { name: who.value.trim() || "world" };
});

let greeted = false;
addEventListener("omg-command-result", (event) => {
  greeted = true;
  show(event.detail.result.text);
  void omg.store.set("last", event.detail.result.text);
});
try {
  const last = await omg.store.get("last");
  if (typeof last === "string" && !greeted) show(last);
} catch {}
`;
  }
  if (options.skill)
    files[`skills/${name}/SKILL.md`] = `---
name: ${name}
description: How to use ${title}'s commands well. Use when the person asks for what ${title} does.
---

# ${title}

1. Run \`omg ${name} hello <name>\` to greet someone.
`;
  return files;
}

/** The files a plugin is made of, relative to its folder: all but hidden ones and node_modules. */
export async function pluginFiles(root: string): Promise<{ files: string[]; bytes: number }> {
  const files: string[] = [];
  let bytes = 0;
  const walk = async (dir: string) => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.name.startsWith(".") || item.name === "node_modules") continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) await walk(full);
      else if (item.isFile()) {
        files.push(path.relative(root, full).split(path.sep).join("/"));
        bytes += (await stat(full)).size;
      }
    }
  };
  await walk(root);
  return { files: files.sort(), bytes };
}

/**
 * The Skill a plugin project's agent gets (`.agents/skills/ohmygame-plugin`): how an OhMyGame plugin is made, with the
 * files `omg plugin new` writes as its example, so it says what this engine does. docs/plugins.md has it all.
 */
export function pluginSkill(): string {
  const sampleManifest = {
    name: "palette",
    displayName: { en: "Palette", "zh-CN": "调色板" },
    version: "0.1.0",
    description: { en: "Manage and preview project color palettes", "zh-CN": "管理与预览项目调色板" },
    icon: "assets/icon.svg",
    categories: ["art", "design"],
    entries: "./entries.mjs",
    pages: [{ id: "panel", place: "project", file: "pages/panel.html", title: { en: "Palette", "zh-CN": "调色板" } }],
  };
  return `---
name: ohmygame-plugin
description: Write, check, visually inspect, and publish a plugin for OhMyGame (omg-plugin.json, entries, pages, Skills). Use when working on the plugin in this project's plugin/ folder, or when asked to make an OhMyGame plugin.
---

# Making an OhMyGame plugin

A plugin is a folder (in plugin projects, \`plugin/\` is already scaffolded on disk) with \`omg-plugin.json\` at its root.

## Workflow

1. Reshape and edit files inside \`plugin/\` (bundle any third-party runtime code; \`node_modules/\` is excluded when publishing).
2. \`omg plugin check plugin\`: validates the manifest, referenced files, schemas, and runs \`risk: "read"\` \`examples\`. Fix every problem or note.
3. \`omg plugin dev plugin --yes\` once: links \`plugin/\` with hot reload on save.
4. If the plugin has a page, run \`omg plugin shot <name>\` and inspect both \`.ohmygame/shots/<name>-<page>-light.png\` and \`-dark.png\`. Fix any script/call errors or visual defects.
5. Publish only when asked: raise \`version\`, then \`omg plugin publish plugin\` (needs \`omg github login\`).

## Choosing the plugin's shape

Do not keep starter parts the plugin doesn't need—pick the shape that fits what the person asked for:

- **Pure panel UI (no CLI / agent commands needed)**:
  - If client-side state (\`omg.store\`, \`omg.file\`, \`omg.attach\`, \`omg.copy\`) is enough, delete \`entries.mjs\` and omit \`"entries"\` from \`omg-plugin.json\`.
  - If the panel needs backend Node/filesystem/secret fetches that agents don't need as tools, keep \`entries.mjs\` and set \`agents: false\` on those UI-only entries so they don't clutter agents' MCP tools.
  - Omit \`"skills"\` unless agents need multi-step workflow instructions.
- **Where a page lives (\`pages[].place\`)**:
  - \`"project"\`: per-project workbench tab in a project's Dock (sprite/asset browser, storyboard, level, or dialogue editor acting on the open project).
  - \`"sidebar"\`: global top-level page in OhMyGame's main sidebar, outside any single project (cloud GPU deployment, model/gateway manager, cross-project dashboard).
  - \`"settings"\`: a section in Settings; \`"home"\`: a card on Home.
- **Headless CLI / agent tool (no UI needed)**: delete \`pages/\` and omit \`"pages"\`; ship \`"entries"\` (and \`"skills"\` when agents benefit from usage guidance).

## omg-plugin.json

\`\`\`json
${JSON.stringify(sampleManifest, null, 2)}
\`\`\`

- \`name\`: lowercase \`a-z0-9-\` slug (first word of its CLI commands). \`version\`, optional \`minAppVersion\` (e.g. \`"0.1.0"\`).
- \`displayName\`, \`description\` (one sentence), \`try\` (up to 3 example chat prompts), page \`title\`, secret/program \`about\`: English string or \`{ "en": "...", "zh-CN": "..." }\`.
- \`icon\`: \`"assets/icon.svg"\` — self-contained SVG \`viewBox="0 0 24 24"\` (< 4 KB) on a filled rounded tile \`<rect x="2" y="2" width="20" height="20" rx="5" fill="..."/>\` using a distinct brand/accent fill (avoid near-black fills that disappear on dark surfaces) and a high-contrast geometric mark (no external URLs or \`<text>\`).
- \`categories\`: array from \`engine, gateway, art, 3d, audio, video, design, story, templates, testing, publishing, online, workflow, integration, agent, theme, learning\`.
- \`secrets\`: \`{ "apiKey": { "about": "Where to get it", "hosts": ["api.example.com"] } }\` (configured in the Plugin panel or \`omg plugin config <name> apiKey <value>\`; substituted into \`{{secret:apiKey}}\` by \`host.fetch\` only on matching \`hosts\`).
- \`uses\`: catalog entries called via \`host.call\` or \`omg.call\` (e.g. \`["canvas_gen"]\`; \`ai_answer\` and \`chat_*\` ask once for AI permission).
- \`programs\`: \`{ "godot": { "about": "...", "find": ["godot"] } }\`. \`skills\`: \`"skills"\` (\`skills/<id>/SKILL.md\` with \`name\` & \`description\` frontmatter). \`templates\`: \`"templates"\` (\`templates/<id>/template.json\` with \`title\`).

## Entries (\`entries.mjs\`)

Default-export an array of \`{ name, summary, description?, risk: "read" | "write" | "paid", scope?: "global" | "project", agents?: boolean, positional?: string[], input: JSONSchema, examples?: [{ about?, input }], async run(input, host) }\`. Return a string or \`{ text, data?, files? }\` (\`files\` lists saved absolute paths).

\`host\`:
- \`host.fetch(url, init)\`: HTTPS fetch (localhost HTTP allowed), substituting \`{{secret:key}}\` on declared \`hosts\`.
- \`host.save(file, bytes, { credit? })\` (under \`.ohmygame/media/plugins/<name>/\`) & \`host.write(file, bytes, { credit? })\` (project-relative): \`bytes\` is \`string | Uint8Array | ArrayBuffer\`; resolves to saved absolute path (\`credit: { source?, author?, license?, url? }\`).
- \`host.read(file)\` → \`Uint8Array\`, \`host.list(folder)\` → \`string[]\`, \`host.project\` (project root path, undefined outside a project), \`host.data\` (persistent plugin data folder).
- \`host.progress(text, fraction?)\`, \`host.signal\`, \`host.run(program, args, { timeoutMs?, background?, cwd? })\` (one-shot CLI or detached user GUI), \`host.which(program)\`, \`host.mcp(server, method, params)\` (stdio MCP), \`host.call(entry, input)\`.
- \`host.process\`: engine-managed background processes for declared \`programs\` (tunnels, local workers, dev/multiplayer servers; scoped by entry \`scope\`): \`start(id, program, args?, { env?, cwd?, at?, replace?, ready?: { pattern?, port?, url?, timeoutMs? } })\`, \`stop(id)\`, \`get(id)\`, \`list()\`. Cleaned up automatically on disable, uninstall, project close, or engine stop.

## Pages

Pages run in an originless sandboxed iframe (instantiate Workers from \`Blob\` URLs). Composite panel skeleton (\`<omg-panel>\` + custom token-styled stage + \`<omg-tabs>\`):

\`\`\`html
<link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
<script type="module" src="/_ohmygame/ui/1/index.js"></script>

<omg-panel>
  <omg-input slot="header" id="q" type="search" placeholder="Search…"></omg-input>
  <omg-select slot="header" id="ratio" value="16:9"><option value="16:9">16:9</option></omg-select>
  <omg-button slot="header" id="create" variant="primary">New</omg-button>

  <div class="stage"><!-- custom preview / timeline / canvas using --color-stage & --color-border --></div>

  <omg-tabs id="tabs" value="edit">
    <omg-tab name="edit" heading="Edit">
      <omg-textarea id="prompt" label="Prompt" rows="3"></omg-textarea>
      <omg-checkbox id="sample" label="Include starter items" checked></omg-checkbox>
    </omg-tab>
    <omg-tab name="export" heading="Export"></omg-tab>
  </omg-tabs>
</omg-panel>
\`\`\`

Three layout & style rules:
1. **Full-bleed elastic panel**: Root tool/workspace panels in \`<omg-panel>\` (\`slot="header"\` toolbar, scrolling body, optional \`slot="footer"\`; \`<omg-page>\` is only for centered settings/setup flows). Panels resize from split view to full window—fill width naturally without outer \`max-width\` wrappers or repeating the plugin's title at the top. Populate initial state on load and check \`document.documentElement.lang\` (\`"en"\` / \`"zh-CN"\`) when localizing UI text.
2. **Use \`<omg-*>\` controls**: Use \`<omg-*>\` elements instead of raw HTML \`<input>\`, \`<select>\`, \`<textarea>\`, \`<button>\`, or custom control/tab CSS. Keep at most one \`variant="primary"\` (ink) button per view.
3. **Neutral token surfaces**: Build custom canvases, previews, timelines, or cards from \`--color-stage\`, \`--color-surface\`, \`--color-surface-raised\`, \`--color-hover\`, \`--color-selected\`, \`1px solid var(--color-border)\` (selected border: \`var(--color-ink)\`), \`--color-text\`, \`--color-text-secondary\`, \`--color-text-tertiary\`, \`--radius-sm|md|lg\`, and \`--space-1|2|3|4|6\`.

### \`window.omg\` bridge (set by \`/_ohmygame/ui/1/index.js\`)

- \`await omg.call("<plugin>_<entry>", input?, ({ message, fraction }) => ...)\` → \`{ text, data?, files?, links? }\` (full catalog name with \`-\` as \`_\`).
- \`await omg.store.get(key?)\`, \`await omg.store.set(key, value)\`, \`await omg.store.remove(key)\` (shared with \`<host.data>/store.json\`, 1 MB max).
- \`omg.state(summary, state?)\`: report current selection/view for \`omg panels\`.
- \`omg.subscribe(["job.finished", "chat.finished", "process.changed"], ({ type, data }) => ...)\` → unsubscribe fn.
- \`await omg.file(path)\` → \`{ type, bytes }\`, \`await omg.fileUrl(path)\` → \`blob:\` URL (project files up to 20 MB).
- \`await omg.attach({ name, imageUrl?, text? })\`, \`await omg.copy(text | { text?, imageUrl? })\`, \`omg.drag(el, () => item)\`, \`omg.menu(contextmenuEvent, [{ label, danger?, disabled?, onSelect }])\`.

### \`<omg-*>\` components

All components respect \`[hidden]\`; form controls expose \`.value\` / \`.checked\` and emit \`input\` & \`change\`.

- **Layout**: \`<omg-panel flush>\` (slots: \`header\`, default, \`footer\`), \`<omg-page heading description wide>\`, \`<omg-section heading description>\` (\`slot="actions"\`), \`<omg-stack direction="column|row" gap="0|1|2|3|4|6" align justify wrap>\`, \`<omg-grid min="150" columns gap>\`, \`<omg-split side side-width>\` (\`slot="sidebar"\`), \`<omg-card heading description>\` (\`slot="actions"\`), \`<omg-list>\` + \`<omg-list-item heading description>\` (slots: \`leading\`, default, \`actions\`), \`<omg-divider label>\`, \`<omg-path path>\`, \`<dl class="omg-kv">\`.
- **Navigation & overlays**: \`<omg-tabs value>\` + \`<omg-tab name heading>\` (\`omg-tab-change\`), \`<omg-disclosure heading open>\` (\`omg-toggle\`), \`<omg-dialog heading description open>\` (\`slot="footer"\`, \`omg-close\`), \`<omg-popover label>\`, \`<omg-menu label>\` (\`.items = [...]\`, \`omg-select\`), \`<omg-tooltip content>\`.
- **Buttons & inputs**: \`<omg-button variant="secondary|primary|ghost|danger" icon full disabled busy>\`, \`<omg-command-button command input variant quiet concurrent>\` (\`omg-command-start|result|error\`), \`<omg-input label value type placeholder hint error>\`, \`<omg-textarea label value rows placeholder hint error>\`, \`<omg-select label value>\` + \`<option>\`, \`<omg-segmented label value>\` + \`<option>\`, \`<omg-combobox label value placeholder>\` + \`<option>\`, \`<omg-radio-group label value>\` + \`<option>\`, \`<omg-switch label checked hint>\`, \`<omg-checkbox label checked hint>\`, \`<omg-slider label min max step value>\`, \`<omg-file-picker label accept multiple>\`.
- **Feedback, data & media**: \`<omg-status tone="neutral|good|warning|bad|busy">\`, \`<omg-badge tone="neutral|info|good|warning|bad">\`, \`<omg-banner tone heading>\` (\`slot="actions"\`), \`<omg-empty heading description>\`, \`<omg-progress label value max>\`, \`<omg-log empty follow>\`, \`<omg-steps>\` + \`<omg-step heading state="pending|current|done|error">\`, \`<omg-table label>\` (\`.columns\`, \`.rows\`), \`<omg-pagination page pages>\`, \`<omg-image file|src ratio fit pixelated checker>\`, \`<omg-tile heading description badge file|src ratio selected>\`, \`<omg-image-preview file|src alt>\`.
`;
}
