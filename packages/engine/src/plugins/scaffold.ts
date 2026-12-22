// What `omg plugin new` writes, and the files a plugin is made of (what `check` measures and `publish` packs).
// As OhMyGame's create-ohmygame-plugin: an entry, and a page and a Skill when asked for.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { isOsMetadata, relativePath } from "../core/relative.ts";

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
    "README.md": [
      `# ${title}`,
      "",
      "An OhMyGame plugin.",
      "",
      "- `omg plugin check .` checks it and runs its entries' examples.",
      "- `omg plugin dev . --yes` links this folder in; saving a file loads it again.",
      ...(options.page ? [`- \`omg plugin shot ${name}\` renders light and dark PNGs of its page to inspect.`] : []),
      `- \`omg ${name} hello Ada\` runs its entry.`,
      "",
    ].join("\n"),
    ".gitignore": "node_modules/\n",
  };
  if (options.page) {
    files["pages/panel.html"] = `<!doctype html>
<!-- Minimal runnable starter placeholder. Redesign the layout, visual centerpiece, and styles like a polished standalone web app for what this plugin does (no fixed header/footer chrome required; see the ohmygame-plugin Skill's references/ui-design.md if present). -->
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
    <script type="module" src="/_ohmygame/ui/1/index.js"></script>
    <script type="module" src="panel.js"></script>
    <style>
      .stage {
        padding: var(--space-4);
        display: grid;
        gap: var(--space-3);
      }
      .row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-2);
      }
      .row omg-input {
        flex: 1 1 160px;
        min-width: 0;
      }
    </style>
  </head>
  <body>
    <omg-panel flush>
      <main class="stage">
        <div class="row">
          <omg-input id="who" value="Ada" aria-label="Name"></omg-input>
          <omg-command-button id="greet" variant="primary" command="${prefix}_hello" input='{"name":"Ada"}'>Say hello</omg-command-button>
        </div>
        <omg-status id="said">Not yet</omg-status>
      </main>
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

/** The files a plugin is made of, relative to its folder: all but hidden ones, OS clutter and node_modules. */
export async function pluginFiles(root: string): Promise<{ files: string[]; bytes: number; dirs: number; symlinks: string[] }> {
  const files: string[] = [];
  const symlinks: string[] = [];
  let bytes = 0;
  let dirs = 0;
  const walk = async (dir: string) => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.name.startsWith(".") || item.name === "node_modules" || isOsMetadata(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isSymbolicLink()) {
        symlinks.push(relativePath(root, full));
      } else if (item.isDirectory()) {
        dirs++;
        await walk(full);
      } else if (item.isFile()) {
        files.push(relativePath(root, full));
        bytes += (await stat(full)).size;
      }
    }
  };
  await walk(root);
  return { files: files.sort(), bytes, dirs, symlinks: symlinks.sort() };
}

