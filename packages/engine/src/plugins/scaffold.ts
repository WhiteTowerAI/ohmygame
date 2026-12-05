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
