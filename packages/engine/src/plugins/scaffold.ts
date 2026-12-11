// What `omg plugin new` writes, and the files a plugin is made of (what `check` measures and `publish` packs).
// As OhMyGame's create-ohmygame-plugin: an entry, and a page and a Skill when asked for.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const titleCase = (name: string) =>
  name
    .split("-")
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");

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
- \`omg plugin dev .\` installs this folder as it is; saving a file loads it again.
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
    <omg-page>
      <omg-section heading="${title}">
        <omg-command-button variant="primary" command="${prefix}_hello" input='{"name":"Ada"}'>Say hello</omg-command-button>
        <omg-status id="said">Not yet</omg-status>
      </omg-section>
    </omg-page>
  </body>
</html>
`;
    files["pages/panel.js"] = `// The panel's script, loaded from beside the page. It keeps the last greeting in the plugin's store, so the panel
// shows it again when it opens, and says what it shows, which agents read with \`omg panels\`.
let asked = 0;
/** Asks OhMyGame something (a call, a file, the store) and waits for its answer. */
const ask = (message) =>
  new Promise((resolve, reject) => {
    const id = \`panel-\${++asked}\`;
    addEventListener("message", function answer(event) {
      if (event.data?.id !== id) return;
      removeEventListener("message", answer);
      if (event.data.omg === "result") resolve(event.data.result);
      else reject(new Error(event.data.message));
    });
    parent.postMessage({ ...message, id }, "*");
  });

function show(text) {
  document.getElementById("said").textContent = text;
  parent.postMessage({ omg: "state", summary: text }, "*");
}

// A greeting got while the last one is read back stays.
let greeted = false;
addEventListener("omg-command-result", (event) => {
  greeted = true;
  show(event.detail.result.text);
  void ask({ omg: "store", key: "last", value: event.detail.result.text });
});
try {
  const { value } = await ask({ omg: "store", key: "last" });
  if (value && !greeted) show(value);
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
description: Write, check, try and publish a plugin for OhMyGame (omg-plugin.json, entries, pages, Skills). Use when working on the plugin in this project's plugin/ folder, or when asked to make an OhMyGame plugin.
---

# Making an OhMyGame plugin

A plugin is a folder with \`omg-plugin.json\` at its top. Installed, its entries are commands like the engine's own
(\`omg <plugin> <command>\`), tools for agents, and what its pages call. Here it lives in \`plugin/\`.

## The loop

1. Change the files in \`plugin/\`.
2. \`omg plugin check plugin\`: checks it as installing would and runs the entries' \`examples\` (those that only read).
   Fix every problem it lists.
3. \`omg plugin dev plugin\` once: links the folder in; from then on every save loads it again. Run its entries
   (\`omg <name> <command> ...\`) to try them; its pages show in the Plugin panel.
4. When the person wants it out: raise \`version\`, then \`omg plugin publish plugin\` (needs \`omg github login\`).

## omg-plugin.json

- \`name\`: lowercase words joined by \`-\`; the first word of its commands. Name it for what it does.
- \`minAppVersion\`: the oldest OhMyGame it runs on, such as \`"0.1.0"\`; raise it when it uses something newer.
- \`displayName\`, \`version\`, \`description\` (one sentence), \`icon\` (an .svg, .png or .webp in the folder, up to 64 KB),
  \`categories\` (engine, gateway, art, 3d, audio, video, design, story, templates, testing, publishing, online,
  workflow, integration, agent, theme, learning).
- Text people read (\`displayName\`, \`description\`, \`about\`, page \`title\`, \`try\`) is English, or language → text
  with "en": \`{ "en": "Pixel Sprites", "zh-CN": "像素精灵" }\`. The app shows the person's language, else English.
- \`secrets\`: \`{ "apiKey": { "about": "What it is and where to get it", "hosts": ["api.example.com"] } }\`. The person
  sets it with \`omg plugin config <name> apiKey <value>\`; the plugin never sees it.
- \`entries\`: the entries module. \`pages\`: \`[{ "id", "place": "project" | "sidebar" | "settings" | "home", "file", "title"? }]\`.
- \`uses\`: other entries its code or pages call, by full name (\`"canvas_gen"\`). \`programs\`: programs on this computer
  \`host.run\` may start: \`{ "godot": { "about": "...", "find": ["godot", "/Applications/Godot.app/Contents/MacOS/Godot"] } }\`.
- \`skills\`: a folder of Skills (\`skills/<name>/SKILL.md\` with YAML front matter \`name\` and \`description\`), active in projects that star (\`omg plugin star <name>\`) or open the plugin.
- \`templates\`: a folder of \`omg new\` templates (\`templates/<id>/template.json\` with \`title\` and optional \`description\`); projects made from a template star this plugin automatically.

## Entries

The module's default export is a list. \`input\` is a JSON Schema the engine checks before \`run\`; put limits and
choices in it (\`enum\`, \`minimum\`, \`default\`). \`risk\` is \`read\`, \`write\` or \`paid\`; \`scope: "project"\` for entries
that work on the project. \`examples\` are what \`omg plugin check\` tries. Return text, or \`{ text, data?, files? }\`.
\`agents: false\` keeps an entry only its pages call (saving a page's own files) out of agents' tools.

\`host\` in \`run(input, host)\`:
- \`host.fetch(url, init)\`: fetch through the engine, https only (this computer may be http). Put \`{{secret:apiKey}}\` in a
  header or the address; the engine fills it in only for that key's hosts.
- \`host.save(file, bytes, { credit? })\` (into the project's media) and \`host.write(file, bytes, { credit? })\` (a file in the project) — optional \`credit: { source?, author?, license?, url? }\` is recorded in \`.ohmygame/assets.json\` and \`CREDITS.md\` when the license asks for it.
- \`host.read(file)\`, \`host.list(folder)\`; \`host.project\` is the project's folder, readable and writable with \`node:fs\`.
- \`host.data\`: the plugin's own folder for downloads and caches. \`host.progress(text, fraction?)\`, \`host.signal\`.
- \`host.run(program, args, { timeoutMs?, background?, cwd? })\`, \`host.which(program)\`: programs the manifest lists.
- \`host.call(entry, input)\`: its own entries and those in \`uses\`; spending or publishing asks the person first.
  \`ai_answer\` (\`{ prompt }\` → \`{ text }\`, a question to the person's own agent, nothing changed) and the chat entries
  use the person's AI: the first time, the person is asked whether the plugin may.

Plugin code runs in its own Node process: it reads only its folder and \`host.data\`, and the project it runs in; it
can't start processes or read the engine's environment.

## Pages

HTML in a sandboxed frame with no origin. Its own scripts, styles, pictures and wasm load by relative address from
the page's folder in the plugin (\`<script type="module" src="panel.js">\`). Put these two lines in \`<head>\` for
OhMyGame's components and styles:

\`\`\`html
<link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
<script type="module" src="/_ohmygame/ui/1/index.js"></script>
\`\`\`

The components (attributes after each name):
- Layout: \`omg-page heading description wide\`, \`omg-section heading description\` (slot \`actions\`),
  \`omg-stack direction="row|column" gap="0|1|2|3|4|6" align justify wrap\` (a column unless \`direction="row"\`),
  \`omg-grid min columns gap\`, \`omg-card heading description\`, \`omg-list\` of \`omg-list-item heading description\`,
  \`omg-divider label\`.
- Buttons: \`omg-button variant="secondary|primary|ghost|danger" disabled busy\` (one primary per view), and
  \`omg-command-button command input variant quiet concurrent\`: runs the entry \`command\` (its full name,
  \`<plugin>_<entry>\` with \`-\` as \`_\`) with \`input\` (JSON text, or the \`input\` property) when clicked, busy and showing its progress while it runs,
  its failure shown beside it. Events: \`omg-command-result\` (\`event.detail.result\` is \`{ text, data? }\`),
  \`omg-command-error\` (\`event.detail.error\`), \`omg-command-start\` (cancel it to not run); they bubble.
- Fields (read \`.value\` or \`.checked\`; \`input\` and \`change\` events): \`omg-input label value type placeholder hint error\`,
  \`omg-textarea label value rows\`, \`omg-select label value\` and \`omg-segmented label value\` with \`<option>\` children,
  \`omg-switch label checked\`, \`omg-checkbox label checked\`, \`omg-slider label min max step value\`.
- State & media: \`omg-status tone="neutral|good|warning|bad|busy"\`, \`omg-badge tone="neutral|info|good|warning|bad"\`,
  \`omg-banner tone="info|good|warning|bad" heading\`, \`omg-empty heading description\`, \`omg-progress label value max\`,
  \`omg-log\` (lines of text), \`omg-steps\` of \`omg-step heading state="pending|current|done|error"\`,
  \`omg-image file="<path>"\` (renders a project file).

Plain HTML and your own \`<style>\` work as well. Colours are CSS variables, so pages follow light and dark:
\`--color-surface\`, \`--color-surface-raised\`, \`--color-fill\`, \`--color-border\`, \`--color-text\`, \`--color-text-secondary\`,
\`--color-accent\`, \`--color-success\`, \`--color-danger\`, \`--font-sans\`, \`--font-mono\`, \`--radius-md\`. \`<html lang>\` is the app's
language (\`en\` or \`zh-CN\`).

From a script, call an entry with \`parent.postMessage({ omg: "call", id, entry, input }, "*")\` and listen for the
\`message\` whose \`data.id\` is that id: \`{ omg: "result", result }\` or \`{ omg: "error", message }\`. A page calls its own
plugin's entries and those in \`uses\` only; what spends, publishes or uses the person's AI from \`uses\` waits for them
to say yes on the page. Add \`progress: true\` to also get \`{ omg: "progress", progress: { message,
fraction } }\` while it runs (what the entry passes to \`host.progress\`). A project's page reads a project file with \`{ omg: "file", id, path }\`:
\`{ omg: "result", result: { type, bytes } }\` (an ArrayBuffer, up to 20 MB); \`<omg-image file="<path>">\` shows one.
A page writes files through its plugin's entries (\`host.write\`). Three more requests:
- \`{ omg: "store", id, key, value? }\` keeps a value (any JSON) for the plugin, or reads it (\`{ value }\`); \`remove: true\`
  takes it out. Entries read the same values in \`host.data\`'s \`store.json\`.
- \`{ omg: "state", summary, state? }\` (no id, no answer) says what the page shows; agents read it with \`omg panels\`, so
  "the frame I picked" means something to them. Say it again when it changes.
- \`{ omg: "subscribe", events: ["job.finished", "chat.finished"] }\` (no id) sends \`{ omg: "event", type, data }\` as
  they happen: an entry changed something (\`data.files\`), an agent's turn ended. Follow what agents do here.
- Chat & clipboard: \`{ omg: "attach", id, item }\` attaches an asset or prompt item to the project's chat composer,
  \`{ omg: "copy", id, text | imageUrl }\` copies text or an image to the clipboard, and
  \`{ omg: "drag-start", item, x, y }\` / \`"drag-move"\` / \`"drag-end"\` drags an item out of the frame into chat or canvas.

A page's own chat with the person's agent: \`chat_start\` and \`chats\` (in \`uses\`) give it chats of its own, out of the
project's list; \`chat_send\` (\`{ chat, text, images? }\`) waits for the turn and \`chat_show\` reads it. The agent is
told which page it is beside, and the plugin's commands.

To try a page: once the plugin is in use (\`omg plugin dev plugin\`), the Plugin panel shows it, reloaded on every
save. To see it yourself, \`omg plugin shot <name>\` draws it with OhMyGame's components, light and dark, saves PNGs
in \`.ohmygame/shots/\` to look at, and lists what went wrong on it (script errors, calls that failed); \`--page\`,
\`--width\` (480 by default), \`--language zh-CN\`. A page has no address of its own to open in a browser. This Skill
and the files in \`plugin/\` are all a plugin needs: don't look for OhMyGame's own source or its \`node_modules\`.

## What \`omg plugin new\` writes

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
