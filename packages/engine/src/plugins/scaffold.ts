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

An OhMyGame Next plugin.

- \`omg plugin check .\` checks it and runs its entries' examples.
- \`omg plugin dev .\` installs this folder as it is; saving a file loads it again.
- \`omg ${name} hello Ada\` runs its entry.
`,
    ".gitignore": "node_modules/\n",
  };
  if (options.page)
    files["pages/panel.html"] = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
    <script type="module" src="/_ohmygame/ui/1/index.js"></script>
  </head>
  <body>
    <omg-page>
      <omg-section heading="${title}">
        <omg-command-button variant="primary" command="${prefix}_hello" input='{"name":"Ada"}'>Say hello</omg-command-button>
        <omg-status id="said">Not yet</omg-status>
      </omg-section>
    </omg-page>
    <script>
      addEventListener("omg-command-result", (event) => (document.getElementById("said").textContent = event.detail.result.text));
    </script>
  </body>
</html>
`;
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
 * The Skill a plugin project's agent gets (`.agents/skills/ohmygame-plugin`): how a Next plugin is made, with the
 * files `omg plugin new` writes as its example, so it says what this engine does. docs/plugins.zh-CN.md has it all.
 */
export function pluginSkill(): string {
  const example = scaffold("palette", { page: true, skill: false });
  return `---
name: ohmygame-plugin
description: Write, check, try and publish a plugin for OhMyGame Next (omg-plugin.json, entries, pages, Skills). Use when working on the plugin in this project's plugin/ folder, or when asked to make an OhMyGame plugin.
---

# Making an OhMyGame Next plugin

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
- \`displayName\`, \`version\`, \`description\` (one sentence), \`icon\` (an .svg, .png or .webp in the folder, up to 64 KB),
  \`categories\` (engine, gateway, art, 3d, audio, video, design, story, templates, testing, publishing, online,
  workflow, integration, theme, learning).
- \`secrets\`: \`{ "apiKey": { "about": "What it is and where to get it", "hosts": ["api.example.com"] } }\`. The person
  sets it with \`omg plugin config <name> apiKey <value>\`; the plugin never sees it.
- \`entries\`: the entries module. \`pages\`: \`[{ "id", "place": "project" | "sidebar" | "settings" | "home", "file", "title"? }]\`.
- \`uses\`: other entries its code or pages call, by full name (\`"canvas_gen"\`). \`programs\`: programs on this computer
  \`host.run\` may start: \`{ "godot": { "about": "...", "find": ["godot", "/Applications/Godot.app/Contents/MacOS/Godot"] } }\`.
- \`skills\`: a folder of Skills every chat's agent gets while it is installed. \`templates\`: a folder of \`omg new\` templates.

## Entries

The module's default export is a list. \`input\` is a JSON Schema the engine checks before \`run\`; put limits and
choices in it (\`enum\`, \`minimum\`, \`default\`). \`risk\` is \`read\`, \`write\` or \`paid\`; \`scope: "project"\` for entries
that work on the project. \`examples\` are what \`omg plugin check\` tries. Return text, or \`{ text, data?, files? }\`.

\`host\` in \`run(input, host)\`:
- \`host.fetch(url, init)\`: fetch through the engine, https only (this computer may be http). Put \`{{secret:apiKey}}\` in a
  header or the address; the engine fills it in only for that key's hosts.
- \`host.save(file, bytes)\` (into the project's media), \`host.write(file, bytes)\` (a file in the project),
  \`host.read(file)\`, \`host.list(folder)\`; \`host.project\` is the project's folder, readable and writable with \`node:fs\`.
- \`host.data\`: the plugin's own folder for downloads and caches. \`host.progress(text, fraction?)\`, \`host.signal\`.
- \`host.run(program, args, { timeoutMs?, background? })\`, \`host.which(program)\`: programs the manifest lists.
- \`host.call(entry, input)\`: its own entries and those in \`uses\`; spending or publishing asks the person first.

Plugin code runs in its own Node process: it reads only its folder and \`host.data\`, and the project it runs in; it
can't start processes or read the engine's environment.

## Pages

Self-contained HTML in a sandboxed frame. Link OhMyGame's page components and styles with these two lines in \`<head>\`,
then use \`<omg-page>\`, \`<omg-section>\`, \`<omg-input>\`, \`<omg-command-button command="<entry>" input='{...}'>\` (its
result comes as the \`omg-command-result\` event). A page calls entries with \`parent.postMessage({ omg: "call", id, entry,
input }, "*")\` and hears \`{ omg: "result" | "error", id }\` back. Scripts go inside the page; nothing loads from \`src\`.
Colours are CSS variables (\`--color-surface\`, \`--color-text\`, \`--color-accent\`...), so pages follow light and dark.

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
`;
}
