// `node scripts/ohmygame-ui.ts [--repo ~/Git/ohmygame] [--ref origin/dev]`: copies OhMyGame's look into the web UI,
// which copies OhMyGame's (docs/decisions.md). Reads the OhMyGame checkout with `git show`, so it never touches
// that checkout's files or branch.
//
//   apps/web/src/ui/           OhMyGame's src/renderer/ui/, as it is: tokens and base components
//   apps/web/src/icons.ts      OhMyGame's icon set
//   apps/web/src/brand/        its logo and mark
//   apps/web/src/project-types/ the pictures on its project type cards
//   apps/web/src/fonts/        the fonts the copied rules use
//   apps/web/src/ohmygame.css  OhMyGame's page styles (SOURCES), only the rules whose classes the web UI uses
//
// Run it again after the web UI starts using a class from OhMyGame, or to take OhMyGame's newer look.
// Next's own rules go in apps/web/src/next.css, never in the copied files.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import postcss, { type AtRule, type Container, type Rule } from "postcss";

const flag = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : process.argv[at + 1]!;
};
const repo = flag("--repo", process.env.OHMYGAME_REPO ?? path.join(os.homedir(), "Git/ohmygame"));
const ref = flag("--ref", "origin/dev");
const web = path.join(import.meta.dirname, "../apps/web/src");

/** In the order OhMyGame's renderer loads them: components' own styles, then styles.css's list. */
const SOURCES = [
  "app-sidebar.css",
  "projects.css",
  "project-card.css",
  "project-frame.css",
  "panel-layout.css",
  "floating-chat.css",
  "model-selector.css",
  "plugins.css",
  "skills.css",
  "discover-dialog.css",
  "game-icon.css",
  "settings.css",
  "theme-preview.css",
  "community.css",
  "home.css",
  "new-game.css",
  "library.css",
  "styles/shell.css",
  "styles/settings.css",
  "styles/pages.css",
  "styles/project-dialogs.css",
  "styles/workspace.css",
  "styles/canvas.css",
  "styles/panels.css",
  "styles/timeline.css",
  "styles/composer.css",
  "styles/preview.css",
  "styles/files.css",
  "styles/light.css",
  "styles/additions.css",
  // Loaded with the canvas, so after the rest; its node rules (a label's status, the form under a node) are the canvas's.
  "game-design.css",
];

const show = (file: string) => execFileSync("git", ["-C", repo, "show", `${ref}:${file.startsWith("src/") ? file : `src/renderer/${file}`}`], { maxBuffer: 64 << 20 });
const list = (folder: string) =>
  execFileSync("git", ["-C", repo, "ls-tree", "--name-only", `${ref}:src/renderer/${folder}`], { encoding: "utf8" }).split("\n").filter(Boolean);
const commit = execFileSync("git", ["-C", repo, "rev-parse", "--short", ref], { encoding: "utf8" }).trim();

// Tokens and components as they are.
rmSync(path.join(web, "ui"), { recursive: true, force: true });
mkdirSync(path.join(web, "ui"));
for (const file of list("ui")) writeFileSync(path.join(web, "ui", file), show(`ui/${file}`));
writeFileSync(path.join(web, "icons.ts"), show("icons.ts"));
rmSync(path.join(web, "brand"), { recursive: true, force: true });
mkdirSync(path.join(web, "brand"));
writeFileSync(path.join(web, "brand/brand-logo.tsx"), show("brand-logo.tsx"));
writeFileSync(path.join(web, "brand/mark.svg"), show("src/shared/assets/ohmygame-mark-v2.svg"));
rmSync(path.join(web, "project-types"), { recursive: true, force: true });
mkdirSync(path.join(web, "project-types"));
for (const file of list("assets/project-types")) writeFileSync(path.join(web, "project-types", file), show(`assets/project-types/${file}`));

// Every word in the web UI's code: a superset of the classes it uses.
const words = new Set<string>();
const read = (folder: string): void => {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) read(file);
    else if (/\.tsx?$/.test(entry.name)) for (const word of readFileSync(file, "utf8").match(/[\w-]+/g) ?? []) words.add(word);
  }
};
read(web);

/** A selector stays when the page could match it: every class it needs is one the code names. */
function used(selector: string): boolean {
  // Classes under :not() or :is()/:where() are alternatives or exclusions, not needs.
  const needs = selector.replace(/:(not|is|where)\((?:[^()]|\([^()]*\))*\)/g, "");
  return (needs.match(/\.[\w-]+/g) ?? []).every((name) => words.has(name.slice(1)));
}

function prune(container: Container): void {
  container.each((node) => {
    if (node.type === "rule") {
      const rule = node as Rule;
      if (rule.parent?.type === "atrule" && (rule.parent as AtRule).name.endsWith("keyframes")) return;
      const kept = rule.selectors.filter(used);
      if (kept.length) rule.selectors = kept;
      else rule.remove();
    } else if (node.type === "atrule") {
      const at = node as AtRule;
      if (at.nodes && !at.name.endsWith("keyframes") && at.name !== "font-face") {
        prune(at);
        if (!at.nodes.length) at.remove();
      }
    } else if (node.type === "comment") node.remove();
  });
}

const out = postcss.root();
for (const file of SOURCES) {
  const sheet = postcss.parse(show(file).toString("utf8"), { from: file });
  prune(sheet);
  if (!sheet.nodes.length) continue;
  out.append(postcss.comment({ text: ` ${file} ` }));
  out.append(sheet.nodes);
}

// Keyframes and fonts only when a kept rule uses them.
const declared = out.toString();
out.walkAtRules((at) => {
  if (at.name.endsWith("keyframes") && !new RegExp(`\\b${at.params}\\b`).test(declared.replace(at.toString(), ""))) at.remove();
  if (at.name === "font-face") {
    const family = /font-family:\s*"?([^";]+)"?/.exec(at.toString())?.[1];
    if (!family || !new RegExp(`font-family:[^;]*${family}`).test(declared.replace(at.toString(), ""))) at.remove();
  }
});
const fonts = new Set<string>();
out.walkDecls("src", (decl) => {
  decl.value = decl.value.replace(/url\("\.\.\/assets\/([^"]+)"\)/g, (_, asset: string) => {
    fonts.add(asset);
    return `url("./fonts/${path.basename(asset)}")`;
  });
});
// The type cards' pictures dissolve in through a mask that comes with them.
out.walkDecls(/^(-webkit-)?mask(-image)?$/, (decl) => {
  decl.value = decl.value.replace(/url\("\.\/assets\/project-types\/([^"]+)"\)/g, 'url("./project-types/$1")');
});
rmSync(path.join(web, "fonts"), { recursive: true, force: true });
mkdirSync(path.join(web, "fonts"));
for (const asset of fonts) writeFileSync(path.join(web, "fonts", path.basename(asset)), show(`assets/${asset}`));

const header = `/* OhMyGame's page styles from ${commit}, only the rules the web UI uses.
   Made by scripts/ohmygame-ui.ts: don't edit; Next's own rules go in next.css. */\n`;
writeFileSync(path.join(web, "ohmygame.css"), header + out.toString().replace(/\n{3,}/g, "\n\n") + "\n");
console.log(`From OhMyGame ${commit}: ui/, icons.ts, ${fonts.size} fonts, ohmygame.css (${out.toString().split("\n").length} lines)`);
