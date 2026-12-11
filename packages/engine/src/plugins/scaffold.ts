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
    "entries.mjs": `// ${title}'s entries: each is a command (omg ${name} hello), a tool for agents and something pages can call.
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
  const example = scaffold("palette", { page: true, skill: false });
  return `---
name: ohmygame-plugin
description: Write, check, visually inspect, and publish a plugin for OhMyGame (omg-plugin.json, entries, pages, Skills). Use when working on the plugin in this project's plugin/ folder, or when asked to make an OhMyGame plugin.
---

# Making an OhMyGame plugin

A plugin is a folder with \`omg-plugin.json\` at its top. Installed, its entries are commands like the engine's own
(\`omg <plugin> <command>\`), tools for agents, and what its pages call. Here it lives in \`plugin/\`.

## The loop

1. Change the files in \`plugin/\`.
2. \`omg plugin check plugin\`: checks the manifest, referenced files, schemas, and runs read-only \`examples\`. Fix every problem it lists.
3. \`omg plugin dev plugin --yes\` once: links the folder in; every save hot-reloads it. Try its entries from the CLI (\`omg <name> <command> ...\`).
4. **If the plugin has a page, always inspect its render**: run \`omg plugin shot <name>\` and view **both** \`.ohmygame/shots/<name>-<page>-light.png\` and \`-dark.png\` (480×720, the typical project dock panel size). Fix any console/call errors, clipped controls, wasted top space, or poor contrast before finishing.
5. When the person asks to publish: raise \`version\`, then \`omg plugin publish plugin\` (needs \`omg github login\`).

## omg-plugin.json

- \`name\`: lowercase words joined by \`-\`; the first word of its commands. Name it for what it does.
- \`minAppVersion\`: the oldest OhMyGame it runs on, such as \`"0.1.0"\`; raise it when relying on newer capabilities.
- \`displayName\`, \`version\`, \`description\` (one sentence), \`icon\` (\`"assets/icon.svg"\` — always craft a crisp self-contained SVG \`viewBox="0 0 24 24"\` under 4 KB on a filled rounded tile \`<rect x="2" y="2" width="20" height="20" rx="5" fill="..."/>\` with a high-contrast geometric mark legible in both light and dark themes, no external URLs or \`<text>\` fonts),
  \`categories\` (engine, gateway, art, 3d, audio, video, design, story, templates, testing, publishing, online,
  workflow, integration, agent, theme, learning).
- Text people read (\`displayName\`, \`description\`, \`about\`, page \`title\`, \`try\` — up to 3 example chat requests) is English, or language → text
  with "en": \`{ "en": "Pixel Sprites", "zh-CN": "像素精灵" }\`.
- \`secrets\`: \`{ "apiKey": { "about": "What it is and where to get it", "hosts": ["api.example.com"] } }\`. Set by the
  person with \`omg plugin config <name> apiKey <value>\`; the plugin never sees raw values.
- \`entries\`: the entries module. \`pages\`: \`[{ "id", "place": "project" | "sidebar" | "settings" | "home", "file", "title"? }]\`.
- \`uses\`: other entries its code or pages call, by full name (\`"canvas_gen"\`). \`programs\`: programs on this computer
  \`host.run\` may start: \`{ "godot": { "about": "...", "find": ["godot", "/Applications/Godot.app/Contents/MacOS/Godot"] } }\`.
- \`skills\`: a folder of Skills (\`skills/<name>/SKILL.md\` with YAML front matter \`name\` and \`description\`), active in projects that star (\`omg plugin star <name>\`) or open the plugin.
- \`templates\`: a folder of \`omg new\` templates (\`templates/<id>/template.json\` with \`title\` and optional \`description\`); projects made from a template star this plugin automatically.

## Entries

The module's default export is an array of entries. \`input\` is a JSON Schema validated before \`run\` (\`enum\`, \`minimum\`,
\`default\`, with defaults filled in before \`run\`). \`risk\` is \`read\`, \`write\` or \`paid\`; \`scope: "project"\` for entries acting on a project (\`host.project\` is undefined when checked outside a project). \`examples\` are
validated (and executed when \`risk: "read"\`) by \`omg plugin check\`. Return a string or \`{ text, data?, files?: string[] }\` (\`files\` lists saved absolute paths from \`host.save\` / \`host.write\`).
\`agents: false\` hides an entry only pages call from agents' MCP tools.

\`host\` in \`run(input, host)\`:
- \`host.fetch(url, init)\`: HTTPS fetch through the engine (localhost may be HTTP). Put \`{{secret:apiKey}}\` in a header or URL; the engine substitutes it only for that secret's \`hosts\`.
- \`host.save(file, bytes, { credit? })\` (saves under \`.ohmygame/media/plugins/<name>/\`) and \`host.write(file, bytes, { credit? })\` (writes project-relative \`file\`, creating parent folders): \`bytes\` accepts \`string | Uint8Array | ArrayBuffer\`, and both resolve to the saved absolute file path \`string\`. Optional \`credit: { source?, author?, license?, url? }\` records attribution in \`.ohmygame/assets.json\` and \`CREDITS.md\`.
- \`host.read(file)\` → \`Uint8Array\`, \`host.list(folder)\` → \`string[]\` (folders end with \`"/"\`); \`host.project\` is the project root path, also readable/writable with \`node:fs\`.
- \`host.data\`: the plugin's persistent cache/data folder. \`host.progress(text, fraction?)\`, \`host.signal\`.
- \`host.run(program, args, { timeoutMs?, background?, cwd? })\`, \`host.which(program)\`: runs declared \`programs\`.
- \`host.call(entry, input)\`: calls own entries or those in \`uses\`; \`ai_answer\` (\`{ prompt }\` → \`{ text }\`) and \`chat_*\` ask the person once for AI permission.

## Pages — Design principles

Pages run in a sandboxed iframe with no origin. Load OhMyGame's stylesheet and components in \`<head>\`:

\`\`\`html
<link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
<script type="module" src="/_ohmygame/ui/1/index.js"></script>
\`\`\`

Follow these 6 rules so every panel feels native to OhMyGame:
1. **Design for a 480px narrow dock first**: Project panels sit beside chat at 400–520px wide (\`480×720\` in \`omg plugin shot\`). Show real data or primary controls immediately above the fold—**do not repeat the plugin's name in a big top title/subtitle** (the panel tab already names it), and avoid stacking multiple filter rows.
2. **Choose the right shell**:
   - **\`<omg-panel>\` (default for 90% of project panels — browsers, inspectors, tools, dashboards)**: edge-to-edge full-height shell with \`slot="header"\` (compact sticky toolbar), independently scrolling body (\`flush\` removes body padding for edge-to-edge lists/grids), and optional \`slot="footer"\` (docked bottom inspector/detail bar, auto-hidden when empty or \`[hidden]\`).
   - **\`<omg-page>\` (setup wizards & settings views)**: centered column of \`<omg-section>\` or \`<omg-steps>\`.
3. **Quiet monochrome aesthetic**: Build with neutral surfaces (\`--color-surface\`, \`--color-surface-raised\`, \`--color-stage\`, \`--color-hover\`, \`--color-selected\`) and 1px hairlines (\`--color-border\`, \`--color-hairline\`). **Never add gradients, drop-shadow cards, decorative rainbow fills, emoji headings, or thick bright-blue selection borders** (mark selected items with \`border-color: var(--color-ink)\` or \`<omg-tile selected>\`).
4. **One primary button**: At most one \`variant="primary"\` (ink) button per view; use default \`secondary\` or \`ghost\` for everything else, \`size="sm"\` in dense toolbars/drawers, and \`icon\` for square \`×\`/icon buttons.
5. **Never raw native form controls**: Always use \`omg-input\`, \`omg-textarea\`, \`omg-select\`, \`omg-segmented\`, \`omg-switch\`, \`omg-checkbox\`, \`omg-slider\`, \`omg-button\`, and \`omg-command-button\` (raw HTML \`<select>\`, \`<textarea>\`, \`<input>\`, and custom blue \`<button>\` break macOS WebKit popup menus, focus behavior, and OhMyGame's monochrome ink palette).
6. **Populate immediately**: Fetch initial read data on load so the panel opens populated; check \`document.documentElement.lang\` (\`"en"\` or \`"zh-CN"\`) when localizing custom UI text.

## Runtime bridge (\`window.omg\`)

Loading \`/_ohmygame/ui/1/index.js\` sets \`window.omg\` globally (do **not** write \`postMessage\` boilerplate or bare \`import\` from \`/_ohmygame/...\`):
- \`await omg.call(entry, input?, onProgress?)\` → \`{ text, data?, files?, links? }\`. **\`entry\` is always the full catalog name** (\`<plugin>_<entry>\` with \`-\` as \`_\`, e.g. \`"sfx_crate_search"\`, or an entry in \`uses\`). Pass \`({ message, fraction }) => ...\` as the 3rd argument for live progress.
- \`await omg.store.get(key?)\` (returns stored value, \`undefined\`/\`null\` if unset, or all values when \`key\` is omitted), \`await omg.store.set(key, value)\`, \`await omg.store.remove(key)\` (shared with \`<host.data>/store.json\`, up to 1 MB).
- \`omg.state(summary, state?)\`: reports what the panel currently shows/selects so agents read it with \`omg panels\`; call whenever selection or mode changes.
- \`omg.subscribe(["job.finished", "chat.finished"], ({ type, data }) => ...)\` → returns an unsubscribe function.
- \`await omg.file(path)\` → \`{ type, bytes: ArrayBuffer }\` (project files up to 20 MB); \`await omg.fileUrl(path)\` → \`blob:\` URL.
- \`await omg.attach({ name, imageUrl?, text? })\`: attaches a \`data:image/...;base64,...\` picture or reference text to the project's chat composer.
- \`await omg.copy(text | { text?, imageUrl? })\`: copies text or a \`data:image/...\` picture to the clipboard.
- \`omg.drag(element, () => ({ name, imageUrl?, text? }))\`: enables cross-iframe dragging into chat or canvas.
- \`omg.menu(contextmenuEvent, [{ label, danger?, disabled?, onSelect }])\`: opens a viewport-clamped context menu on right-click.

## Components & CSS tokens

All components honour \`[hidden]\`, and boolean states (\`disabled\`, \`busy\`, \`open\`, \`selected\`) work as both attributes and JS properties. Form controls expose \`.value\` (or \`.checked\`) and fire \`input\` and \`change\`; adding, removing, or changing \`<option>\` text dynamically updates \`<omg-select>\` and \`<omg-segmented>\`.

- **Shells & layout**:
  - \`<omg-panel flush>\`: slots \`header\` (flex-row toolbar with 12px padding & bottom hairline: \`omg-input\` flexes to fill, selects/buttons stay compact), default (scrolling body, 12px padding unless \`flush\`), \`footer\` (flex-column docked bottom detail bar with 12px padding, top hairline & raised surface; auto-hidden when empty or \`[hidden]\`).
  - \`<omg-page heading description wide>\`, \`<omg-section heading description>\` (\`slot="actions"\`).
  - \`<omg-stack direction="column|row" gap="0|1|2|3|4|6" align="start|center|end|stretch|baseline" justify="start|center|end|between" wrap>\`.
  - \`<omg-grid min="150" columns gap="0|1|2|3|4|6">\` (\`min\` is a plain pixel number, e.g. \`min="130"\`).
  - \`<omg-card heading description>\` (\`slot="actions"\`), \`<omg-list>\` of \`<omg-list-item heading description>\` (slots: \`leading\`, default trailing value, \`actions\`), \`<omg-divider label>\`, and \`<dl class="omg-kv"><dt>Key</dt><dd>Value</dd></dl>\` for compact metadata rows.
- **Navigation & overlays**:
  - \`<omg-tabs value="tab-a">\` of \`<omg-tab name="tab-a" heading="Title">\` (fires \`omg-tab-change\` with \`detail.value\`).
  - \`<omg-disclosure heading="Advanced" open>\` (collapsible block; fires \`omg-toggle\` with \`detail.open\`).
  - \`<omg-dialog heading description open>\` (\`slot="footer"\`; fires cancelable \`omg-close\`).
- **Buttons & fields**:
  - \`<omg-button variant="secondary|primary|ghost|danger" size="md|sm" icon full disabled busy>\`.
  - \`<omg-command-button command="<plugin>_<entry>" input variant size quiet concurrent>\` (set \`.input = {...}\` from JS; fires \`omg-command-start\`, \`omg-command-result\` with \`detail: { command, result }\`, \`omg-command-error\` with \`detail: { command, error }\`).
  - \`<omg-input label value type="text|search|number|password|url" size="md|sm" min max step placeholder hint error>\`, \`<omg-textarea label value rows placeholder hint error>\`.
  - \`<omg-select label value size="md|sm">\` and \`<omg-segmented label value>\` with \`<option value="...">Label</option>\` children (keep segmented to 2–4 short choices at 480px).
  - \`<omg-switch label checked hint>\`, \`<omg-checkbox label checked hint>\`, \`<omg-slider label min max step value>\` (includes live numeric readout).
- **Feedback & media**:
  - \`<omg-status tone="neutral|good|warning|bad|busy">Text</omg-status>\`, \`<omg-badge tone="neutral|info|good|warning|bad">Text</omg-badge>\`.
  - \`<omg-banner tone="info|good|warning|bad" heading>\` (default slot: message text; \`slot="actions"\`: buttons).
  - \`<omg-empty heading description>\` (\`slot="icon"\`, default slot: action buttons), \`<omg-progress label value max>\`.
  - \`<omg-log empty="No output yet." follow>\` (set \`.text = lines.join("\\n")\` or \`textContent\`; max height \`--omg-log-height\`, 280px default).
  - \`<omg-steps>\` of \`<omg-step heading state="pending|current|done|error" open>\` (\`slot="summary"\`, default slot: active step controls — for multi-step setup wizards).
  - \`<omg-image file="path/in/project" | src="..." ratio="16/9|1" fit="contain|cover" pixelated checker>\`, \`<omg-tile heading description badge file|src ratio="1" fit="contain|cover" pixelated checker selected>\`.
- **CSS tokens**:
  - Surfaces & borders: \`--color-stage\` (sunken input/canvas well), \`--color-surface\` (panel background), \`--color-surface-raised\` / \`--color-fill\` (cards & tracks), \`--color-hover\`, \`--color-selected\`, \`--color-border\`, \`--color-border-strong\`, \`--color-hairline\`.
  - Text & status: \`--color-text\`, \`--color-text-secondary\`, \`--color-text-tertiary\`, \`--color-ink\` & \`--color-on-ink\`, \`--color-link\`, \`--color-accent\` & \`--color-on-accent\`, \`--color-success\`, \`--color-warning\`, \`--color-danger\`.
  - Type, radius & space: \`--font-sans\`, \`--font-mono\`, \`--text-xs\` (11px), \`--text-sm\` (12px), \`--text-md\` (13px), \`--text-lg\` (15px), \`--radius-sm\` (6px), \`--radius-md\` (8px), \`--radius-lg\` (12px), \`--space-1..4,6\` (4, 8, 12, 16, 24px).

A page's own chat with the person's agent: \`chat_start\` and \`chats\` (in \`uses\`) give it chats of its own; \`chat_send\` (\`{ chat, text, images? }\`) waits for the turn and \`chat_show\` reads it. \`node_modules/\` is excluded when publishing—bundle any third-party runtime code into \`plugin/\` (and instantiate Workers from \`Blob\` URLs since pages run in originless iframes). This Skill and the files in \`plugin/\` are all a plugin needs: don't look for OhMyGame's own source or its \`node_modules\`.

## Starter files (\`omg plugin new --page\`)

omg-plugin.json:

\`\`\`json
${example["omg-plugin.json"]!.trim()}
\`\`\`

entries.mjs:

\`\`\`js
${example["entries.mjs"]!.trim()}
\`\`\`

pages/panel.html:

\`\`\`html
${example["pages/panel.html"]!.trim()}
\`\`\`

pages/panel.js:

\`\`\`js
${example["pages/panel.js"]!.trim()}
\`\`\`
`;
}
