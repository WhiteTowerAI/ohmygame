// The authoring Skill (`.agents/skills/ohmygame-plugin/`), workspace `AGENTS.md` notes, and unified 4-driver
// Plugin Studio instructions shipped to Plugin Studio workspaces (`omg new --kind plugin`, `plugin_studio`, and
// auto-synced before chat staging with hash-based user-edit preservation).
// Structured with progressive disclosure: a lean procedural SKILL.md plus focused references loaded on demand.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MAX_PLUGIN_CATEGORIES, PLUGIN_CATEGORIES, type PluginCategoryGroup } from "@omg/protocol";
import { readStored, stringsOf, writeStored } from "../core/stored.ts";
import { PROJECT_SKILLS } from "../skills/library.ts";

const CATEGORY_GROUP_LABELS: Record<PluginCategoryGroup, string> = {
  create: "Creative tools",
  engine: "Game engines",
  ship: "Platforms & publishing",
  models: "AI models",
  agents: "Agents",
  connect: "Workflow & testing",
};

const CATEGORY_GUIDE = (["create", "engine", "ship", "models", "agents", "connect"] as const)
  .map((group) => {
    const ids = PLUGIN_CATEGORIES.filter((category) => category.group === group).map((category) => `\`${category.id}\``);
    return `${CATEGORY_GROUP_LABELS[group]} (${ids.join(", ")})`;
  })
  .join("; ");

/** Workspace instructions written to `AGENTS.md` at the root of every plugin project. */
export const PLUGIN_PROJECT_NOTES =
  `This workspace is an OhMyGame Plugin Studio authoring a standalone plugin inside \`plugin/\` (with an isolated test game inside \`sandbox/\`). Craft pages like focused mini-apps—not text-heavy admin forms: put the interactive visual centerpiece first, prefer \`<omg-icon>\` over verbose button labels or hand-drawn control SVGs, opt into \`data-live-theme\`, use compact \`size="sm"\` / \`inline\` controls and \`omg.toast()\` / \`omg.confirm()\`, author a full-bleed \`64×64\` \`plugin/assets/icon.svg\`, write bilingual (\`en\` + \`zh-CN\`) manifest copy, and set 1–${MAX_PLUGIN_CATEGORIES} Discover \`categories\` (primary first). Follow \`.agents/skills/ohmygame-plugin/SKILL.md\` and its \`references/\`: run \`omg plugin check plugin\`, keep Studio isolation (already linked with \`--studio\`; if unlinked run \`omg plugin dev plugin --studio --yes\`—never omit \`--studio\` unless explicitly asked to install globally), test against \`sandbox/\` via \`omg plugin lab\`, verify pages visually with \`omg plugin shot <name> --strict\` (plus \`--step\`) and \`omg plugin logs <name>\`, and run \`omg plugin publish plugin\` only when asked. Keep all plugin files inside \`plugin/\`.`;

/**
 * Engine-injected authoring context for Plugin Studio chats across ALL 4 drivers (Claude Code, Codex, Pi, ACP)
 * so agents that ignore `AGENTS.md` (Claude Code) or speak MCP (Codex, ACP) receive exact, contradiction-free commands.
 */
export function pluginAuthoringInstructions(options: { relativeFolder: string; usesMcp: boolean }): string {
  const folder = options.relativeFolder || "plugin";
  const verify = options.usesMcp
    ? `Use ohmygame MCP tools: \`plugin_check\` (\`folder: "${folder}"\`), \`plugin_dev\` with \`studio: true\` ONLY if unlinked (NEVER omit \`studio: true\` unless the person explicitly asks to install globally), \`plugin_lab\` to inspect/reset \`sandbox/\`, \`plugin_shot\` with \`strict: true\` (and optional \`step\`) to visually verify light/dark renders, \`plugin_logs\` to read runtime errors, and \`plugin_publish\` ONLY when explicitly asked.`
    : `Run \`omg plugin check ${folder}\`, keep Studio isolation (if unlinked run \`omg plugin dev ${folder} --studio --yes\`—NEVER omit \`--studio\` unless the person explicitly asks to install globally), manage \`sandbox/\` with \`omg plugin lab\`, visually inspect pages with \`omg plugin shot <name> --strict\` (plus \`--step\`), read runtime errors with \`omg plugin logs <name>\`, and run \`omg plugin publish ${folder}\` ONLY when explicitly asked.`;
  return [
    `Plugin Studio workspace: author this standalone OhMyGame plugin inside \`${folder}/\` (its isolated test game lives in \`sandbox/\`; project-scoped entries and pages automatically target \`sandbox/\`).`,
    `Read \`.agents/skills/ohmygame-plugin/SKILL.md\` (and its \`references/\` on demand) before shaping pages, icons, or \`entries.mjs\`.`,
    `UI craft bar: build focused mini-apps—not text-heavy admin forms—leading with an interactive centerpiece, using \`<omg-icon>\` (58 Solar Linear icons) instead of hand-drawn control SVGs or emoji glyphs, \`data-live-theme\` for reload-free theme sync, compact \`size="sm"\` / \`inline\` controls, \`omg.toast()\` / \`omg.confirm()\`, and a full-bleed \`64×64\` \`${folder}/assets/icon.svg\`. Keep explicit safety/consequence labels for publishing, config, and destructive actions.`,
    verify,
  ].join(" ");
}

/** The folder path inside a plugin project where the meta-skill lives. */
export const PLUGIN_SKILL_DIR = path.join(PROJECT_SKILLS, "ohmygame-plugin");

const SYNC_RECORD_REL = path.join(".ohmygame", "plugin-skill-sync.json");
const SYNC_RECORD_VERSION = 1;

interface PluginSkillSyncState {
  version: number;
  files: Record<string, string>;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function readSyncState(projectRoot: string): { state: PluginSkillSyncState; unreadable: boolean } {
  const file = path.join(projectRoot, SYNC_RECORD_REL);
  try {
    const stored = readStored<PluginSkillSyncState>(file, { version: SYNC_RECORD_VERSION, files: {} }, (parsed) => {
      if (parsed.version !== SYNC_RECORD_VERSION) return undefined;
      const rawFiles = parsed.files;
      if (!rawFiles || typeof rawFiles !== "object" || Array.isArray(rawFiles)) return undefined;
      const files = stringsOf(rawFiles as Record<string, unknown>);
      return files ? { version: SYNC_RECORD_VERSION, files: { ...files } } : undefined;
    });
    return { state: stored.value, unreadable: Boolean(stored.unreadable) };
  } catch {
    return { state: { version: SYNC_RECORD_VERSION, files: {} }, unreadable: true };
  }
}

function writeSyncState(projectRoot: string, files: Record<string, string>): void {
  const dest = path.join(projectRoot, SYNC_RECORD_REL);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeStored(dest, { version: SYNC_RECORD_VERSION, files });
}

const SAMPLE_MANIFEST = {
  name: "palette",
  displayName: { en: "Palette Studio", "zh-CN": "调色板工坊" },
  version: "0.1.0",
  description: {
    en: "Extract, compare, and apply cohesive color palettes across your game assets.",
    "zh-CN": "提取、对比并应用统一的游戏配色方案，保持美术风格一致。",
  },
  about: {
    en: "Build project color palettes from sprites or screenshots, preview contrast in real time, and send swatches straight to chat or save them into your game.",
    "zh-CN": "从精灵图或游戏截图中一键提取配色方案，实时预览对比度，并直接发送到对话或写入项目资产。",
  },
  icon: "assets/icon.svg",
  categories: ["art", "design"],
  entries: "./entries.mjs",
  pages: [{ id: "panel", place: "project", file: "pages/panel.html", title: { en: "Palette Studio", "zh-CN": "调色板工坊" } }],
  try: [
    { en: "Extract a 6-color palette from our hero sprite", "zh-CN": "从主角精灵图里提取一套 6 色调色板" },
  ],
};

const SKILL_MD = `---
name: ohmygame-plugin
description: Design, build, test, and publish OhMyGame plugins inside plugin/ (pages, icons, entries, Skills). Use when creating, styling, refactoring, or debugging an OhMyGame plugin or panel.
---

# Crafting an OhMyGame Plugin

Build every plugin inside \`plugin/\` as a **focused mini-app or tactile creative tool**—not a text-heavy admin form.

## Craft Bar (Balanced by Plugin Domain)

1. **Stage first, chrome minimal**: On creative, visual, audio, and asset plugins (\`art\`, \`3d\`, \`audio\`, \`video\`, \`design\`, \`story\`), the interactive stage (canvas, sprite/model preview, waveform, cover gallery, timeline) owns ≥ 50% of the initial viewport. Skip redundant Dock-title \`<h1>\` banners and boilerplate \`slot="header"\` bars; tuck secondary knobs inside \`<omg-popover>\` or \`<omg-disclosure>\`.
2. **Icons over label clutter—never over safety**: Use \`<omg-icon name="..." size="sm">\` (58 Solar Linear glyphs) with \`aria-label\` / \`<omg-tooltip>\` for compact toolbar actions, segmented view switches (\`<option data-icon="...">\`), and inspector rows (\`inline\`, \`size="sm"\`). Never hand-draw inline \`<svg>\` inside buttons or use emoji/Unicode arrows as UI icons. **Exception**: on publishing, settings, account, or destructive operations (\`publishing\`, \`engine\`, \`online\`, \`settings\`), keep explicit human-readable consequence copy—restraint removes decorative fluff, never safety clarity.
3. **Zero-reload theme sync & native feedback**: Opt every stateful page into \`data-live-theme\` on the UI kit \`<script>\`, redraw canvases on \`omg-theme-change\`, and use \`omg.toast()\` / \`omg.confirm()\` instead of raw status lines or \`window.confirm\`.
4. **App-icon & storefront polish**: Ship a full-bleed \`64×64\` \`plugin/assets/icon.svg\` (distinct from 16px \`<omg-icon>\` glyphs), bilingual (\`en\` + \`zh-CN\`) manifest copy, **1–${MAX_PLUGIN_CATEGORIES} \`categories\`** (primary first), minimal \`uses\` / \`secrets\` / \`programs\`, and runnable \`examples\` in \`entries.mjs\`.

## Reference Guides (Load On Demand)

- **Designing pages, worked micro-patterns, icons, or QA** → read [references/ui-design.md](references/ui-design.md).
- **58 \`<omg-icon>\` names, \`<omg-*>\` attributes, \`window.omg\` limits & gotchas** → read [references/plugin-ui.md](references/plugin-ui.md).
- **Writing \`entries.mjs\`, \`host.*\` (\`fetch\`, \`endpoints\`, \`mcp\`, \`process\`, \`run\`, \`tool\`), \`uses\`, or AI** → read [references/host-api.md](references/host-api.md).

## 10-Step Authoring & Verification Loop

1. **Choose the shape**:
   - **Pure UI app**: delete \`plugin/entries.mjs\` and omit \`"entries"\` if \`omg.store\`, \`omg.file\`, \`omg.call\` (\`uses\`), \`omg.attach\`, and \`omg.copy\` suffice. Keep \`entries.mjs\` with \`agents: false\` only for UI-private Node/fs/secret helpers.
   - **Pick \`pages[].place\`**: \`"project"\` (Dock workbench acting on the open game / \`sandbox/\`), \`"sidebar"\` (global cross-project app), \`"home"\` (hard-clipped **\`220px\`** glanceable card), \`"settings"\` (hard-clipped \`420px\` config; skip if only \`secrets\`/\`endpoints\`/\`programs\` are needed).
   - **Headless CLI / agent / engine plugin**: delete \`plugin/pages/\` and omit \`"pages"\`.
2. **Write a 4-line Interaction Brief** before editing any page:
   - **Object**: What real game file or live data is the user manipulating?
   - **Gesture**: What direct canvas/pointer/click gesture works immediately without filling a form?
   - **Controls**: Which compact \`<omg-icon>\` / \`inline\` / \`size="sm"\` controls stay visible, and which hide in \`<omg-popover>\` / \`<omg-disclosure>\`?
   - **Space**: Narrow (\`380px\`) vs wide (\`960px+\`) or fixed height (\`220px\` Home / \`420px\` Settings) + alive first-open sample.
3. **Build cleanly inside \`plugin/\`**: bundle runtime deps inside \`plugin/\` (\`node_modules/\` is excluded; ≤ 50 MB and ≤ 5,000 entries); edit existing styles instead of stacking override blocks; persist durable state in \`omg.store\` and live selection in \`omg.state(...)\`.
4. **Validate statically**: run \`omg plugin check plugin\` (or MCP \`plugin_check\`). Fix every error and review advisory \`UI_*\` / category notes.
5. **Keep Studio isolation**: Plugin Studios start auto-linked with \`--studio\`. If unlinked, run \`omg plugin dev plugin --studio --yes\` (MCP \`plugin_dev\` with \`studio: true\`). **Never omit \`--studio\`** unless the person explicitly asks to install globally.
6. **Test against \`sandbox/\`**: project-scoped entries, pages, \`plugin check\` examples, and \`plugin shot\` automatically target \`<studio>/sandbox/\` (seeded with a sample pixel game). Use \`omg plugin lab\` (MCP \`plugin_lab\`) to inspect, reset (\`sample\` / \`empty\`), or copy a real game into \`sandbox/\`.
7. **Render & interact headlessly**: run \`omg plugin shot <name> --strict\` (MCP \`plugin_shot\` with \`strict: true\`). Defaults match real host sizes (\`1040×720\` sidebar, \`480×720\` project, \`480×220\` home, \`720×420\` settings). Add \`--step "click #btn"\` / \`--step "expect text #out ok"\` / \`--step "shot"\` to verify live interactions, \`--language zh-CN\` for localization, and \`--width 380\` / \`--width 960\` for responsive panels.
8. **Inspect PNGs, \`report.json\`, and logs**: open every captured light and dark PNG as an image, review \`report.json\` (\`layout\`, \`uiWarnings\`), and read \`omg plugin logs <name>\` (MCP \`plugin_logs\`) for runtime or page errors.
9. **Fix & re-shoot**: resolve every visual, contrast, overflow, or runtime issue until \`check\` and \`shot --strict\` pass cleanly.
10. **Publish only when asked**: bump \`version\`, re-check, then run \`omg plugin publish plugin\` (preview before \`--yes\`).

## omg-plugin.json Essentials

\`\`\`json
${JSON.stringify(SAMPLE_MANIFEST, null, 2)}
\`\`\`

- **Identifiers**: \`name\`, \`pages[].id\`, and \`programs\` keys match \`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$\` (\`name\` ≤ 40 chars, never \`"plugin"\` or a built-in command). \`secrets\` keys are camelCase alphanumeric (\`^[a-zA-Z][a-zA-Z0-9]*$\`).
- **Versioning**: \`version\` (semver) and optional \`minAppVersion\` (set when relying on newer capabilities like \`endpoints\`, \`secrets.*.optional\`, \`tool\`, \`omg.toast\`, \`<omg-icon>\`, or \`data-live-theme\`).
- **Localized copy**: \`displayName\` (≤ 60), \`description\` (≤ 500), \`about\` (≤ 1,500), \`try\` (≤ 3 × 200), page \`title\` (≤ 40), \`secrets[].title\` (≤ 60), secret/endpoint/program \`about\` (≤ 400) accept plain English or \`{ "en": "...", "zh-CN": "..." }\` (\`en\` required).
- **Discover \`categories\`**: **1–${MAX_PLUGIN_CATEGORIES}** canonical IDs, **primary first**: ${CATEGORY_GUIDE}. Single-vendor AI models use \`["model", "<media>"]\`; multi-provider routers use \`["gateway"]\`.
- **Optional manifest fields**: \`icon\` (\`.svg\`/\`.png\`/\`.webp\` ≤ 64 KB), \`homepage\` (\`https://\`, ≤ 300), \`entries\`, \`uses\` (≤ 50), \`pages\` (≤ 8; \`area\`: \`left|center|right|bottom\` on \`project\` only), \`secrets\` (\`{ title?, about, hosts, optional? }\`), \`endpoints\` (\`{ title?, about }\`), \`programs\` (\`{ about, find }\`), \`skills\`, \`templates\`, \`web\` (\`{ when, match?, build, folder }\`), \`agents\` (≤ 5 ACP).
`;

const UI_DESIGN_MD = `# Designing Focused Plugin Pages & Icons

Build plugin pages as **tactile, low-chrome creative tools**—matching OhMyGame's light/dark palette while expressing a domain-authentic centerpiece.

---

## 1. Real Host Sizes & Layout Archetypes by \`place\`

| \`place\` | Host container size | Default \`shot\` | Layout architecture |
| --- | --- | --- | --- |
| \`"sidebar"\` | Full window (\`480px–1400px+\`) | \`1040×720\` | Full-page app with \`<omg-panel flush>\` or scrolling \`body\`. Multi-column layout above \`820px\` that stacks cleanly below \`500px\`. |
| \`"project"\` | Dock panel (\`360–520px\`, expands to \`900px+\`) | \`480×720\` | Tactile sidecar workbench. Lead with the interactive canvas/stage; expand into stage + compact \`.omg-inspector\` above \`~800px\`. Never repeat the Dock tab title as an \`<h1>\`/\`<h2>\`, and reserve \`slot="header"\` / \`slot="footer"\` strictly for search/browse grids with a selection bar. |
| \`"home"\` | Hard-clipped **\`220px\` tall** | \`480×220\` | Glanceable summary + 1 primary action + compact icon utilities. Omit \`<omg-panel>\` and keep total height cleanly ≤ \`220px\` (\`shot --strict\` flags vertical overflow on Home). |
| \`"settings"\` | Hard-clipped **\`420px\` tall** | \`720×420\` | Structured config via \`<omg-page>\`, \`<omg-section>\`, \`<omg-steps>\`, \`<omg-card>\`, and \`<dl class="omg-kv">\`. Explicit explanatory labels are welcome here. |

---

## 2. Four Worked Micro-Patterns

Adapt these patterns to your plugin's domain—prefer real kit components (\`<omg-icon>\`, \`size="sm"\`, \`inline\`, \`data-live-theme\`, \`omg.toast\`) over hand-rolled \`<button>\` / inline \`<svg>\` controls.

### Pattern 1 — Direct-Manipulation Stage + Floating Icon Strip (\`project\`)
\`\`\`html
<omg-panel flush>
  <main class="workbench">
    <div class="stage">
      <canvas id="canvas" width="256" height="256"></canvas>
      <div class="float-bar">
        <omg-segmented id="bg" size="sm" value="checker" aria-label="Backdrop">
          <option value="checker" data-icon="grid-lines">Checker</option>
          <option value="dark" data-icon="eye-off">Dark</option>
          <option value="light" data-icon="eye">Light</option>
        </omg-segmented>
        <omg-tooltip content="Reset">
          <omg-button id="reset" size="sm" variant="ghost" icon aria-label="Reset">
            <omg-icon name="reset" size="sm"></omg-icon>
          </omg-button>
        </omg-tooltip>
      </div>
    </div>
  </main>
</omg-panel>
\`\`\`
Style \`.float-bar\` with \`background: var(--color-float); border: 1px solid var(--color-border); box-shadow: var(--shadow-float);\` so it stays crisp over light, dark, and checkered canvases.

### Pattern 2 — Compact Inspector Stack (zero verbose prose)
\`\`\`html
<div class="omg-inspector">
  <omg-slider id="scale" inline label="Scale" min="1" max="8" step="1" value="4" unit="×"></omg-slider>
  <omg-select id="mode" inline size="sm" label="Filter" value="nearest">
    <option value="nearest">Pixel crisp</option>
    <option value="smooth">Smooth</option>
  </omg-select>
  <omg-switch id="grid" inline label="Pixel grid" checked></omg-switch>
  <omg-disclosure heading="Export">
    <omg-input id="out" inline size="sm" label="Path" value="assets/out.png"></omg-input>
  </omg-disclosure>
</div>
\`\`\`
- Every icon-only button carries \`aria-label\` (and \`<omg-tooltip>\`).
- At most **one** \`variant="primary"\` button visible per view; use default (\`secondary\`) or \`ghost\` for supporting actions.

### Pattern 3 — Compact \`220px\` Home Card (no scroll, zero bloat)
\`\`\`html
<main class="card">
  <div class="top">
    <span class="stat"><strong id="count">4</strong> sprites ready</span>
    <omg-tooltip content="Refresh">
      <omg-button id="refresh" size="sm" variant="ghost" icon aria-label="Refresh">
        <omg-icon name="refresh" size="sm"></omg-icon>
      </omg-button>
    </omg-tooltip>
  </div>
  <div class="preview-strip" id="thumbs"></div>
  <div class="row">
    <omg-button id="go" size="sm" variant="primary" full><omg-icon name="play" size="sm"></omg-icon> Quick check</omg-button>
    <omg-tooltip content="Copy summary">
      <omg-button id="copy" size="sm" icon aria-label="Copy summary"><omg-icon name="copy" size="sm"></omg-icon></omg-button>
    </omg-tooltip>
  </div>
</main>
\`\`\`

### Pattern 4 — Live Theme Sync + Local Toast & Confirm
\`\`\`html
<script type="module" src="/_ohmygame/ui/1/index.js" data-live-theme></script>
\`\`\`
\`\`\`js
const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
addEventListener("omg-theme-change", () => redrawCanvas()); // Canvas 2D reads token("--color-text"), never matchMedia()

resetBtn.addEventListener("click", async () => {
  const ok = await omg.confirm({ heading: "Reset edits?", confirmLabel: "Reset", danger: true });
  if (!ok) return;
  resetEdits();
  omg.toast("Restored original sprite", { tone: "good" });
});
\`\`\`

---

## 3. Two Distinct Icon Systems (Never Confuse Them)

1. **In-page UI controls → \`<omg-icon name="..." size="xs|sm|md|lg">\`**:
   - Always pick from the 58 curated Solar Linear names in [references/plugin-ui.md](references/plugin-ui.md) so stroke weight, optical size, and \`currentColor\` match OhMyGame's native UI.
   - Never embed raw inline \`<svg>\` inside buttons/controls or type Unicode symbols/emojis (\`↺\`, \`⚙\`, \`✕\`) as button icons. (Domain illustrations, charts, and diagrams in the visual stage may still use \`<svg>\` freely.)
2. **Plugin App Icon (\`plugin/assets/icon.svg\`) → bespoke full-bleed \`64×64\` tile**:
   - Renders inside \`<img>\` at \`16×16\` (Dock tabs, sidebar, \`+\` menu) up to \`56×56\` (Discover / Studio headers).
   - Use \`viewBox="0 0 64 64"\`, full-bleed \`<rect width="64" height="64" rx="14" fill="url(#bg)"/>\`, subtle inner rim (\`stroke="#ffffff" stroke-opacity="0.22"\`), and bold layered filled shapes inside \`12..52\` (fills ≥ \`8px\`, strokes ≥ \`5px\`, gaps ≥ \`4px\`).
   - **Self-contained only**: no \`currentColor\`, CSS \`var(--...)\`, \`<text>\`, external URLs, \`<script>\`, or \`<feGaussianBlur>\`. Keep SVG ≤ 4 KB (or crisp \`128–256px\` \`.png\`/\`.webp\` ≤ 64 KB).

---

## 4. Surface Elevation Ladder & Dual-Theme Safety

**Light-mode trap**: in light theme, \`--color-app\` and \`--color-surface-raised\` share \`#f2f2f2\`, while \`--color-surface\` is \`#ffffff\` and \`--color-stage\` is \`#fafafa\`.
- **Dock / studio base**: \`--color-surface\` backdrop + \`--color-surface-raised\` cards (\`1px solid var(--color-border)\`) + \`--color-stage\` recessed canvas well + \`--color-float\` floating overlays.
- **Sidebar dashboard**: \`--color-stage\` or \`--color-app\` backdrop + \`--color-surface\` cards (\`1px solid var(--color-border)\`, \`var(--shadow-surface)\`). Never place \`--color-surface-raised\` cards directly on \`--color-app\`.
- **WebKit-safe custom accent** (do not use CSS \`light-dark()\`): define dark defaults on \`:root\` and light overrides on \`:root[data-appearance="light"]\`, setting \`--omg-accent\` to tint sliders, switches, and checkboxes.
- **Narrow-Dock safety (\`360px\`)**: set \`min-width: 0\` on flex/grid children, \`flex-wrap: wrap\` on action rows, cap \`<omg-segmented>\` to 2–4 short or icon-only options, and avoid locking narrow \`<omg-panel flush>\` wrappers to \`height: 100%; overflow: hidden\`.

---

## 5. Falsifiable Visual & Interactive QA Checks

Run \`omg plugin shot <name> --strict\` (plus \`--step\` for interactive state transitions) and inspect every PNG + \`report.json\`:
1. **Stage prominence**: Creative centerpiece dominates ≥ 50% of the viewport with alive first-open data (real project/sandbox data or a crisp built-in sample).
2. **Light + dark parity**: Cards, borders, floating overlays, accent inks, and canvas drawings read clearly in both \`-light.png\` and \`-dark.png\`.
3. **Zero layout/runtime defects**: \`problems: []\` in \`report.json\` (zero script/console errors, zero 4xx/5xx requests, zero broken images, zero horizontal overflow, zero Home \`220px\` clipping, zero native \`<select>\`) and zero \`uiWarnings\` (\`UI_ICON_UNKNOWN\`, unlabeled icon buttons, multiple visible primary buttons).
4. **Clean logs**: \`omg plugin logs <name>\` shows \`errorCount: 0\` at the active revision.
`;

const PLUGIN_UI_MD = `# Plugin UI Kit (\`sdk/plugin-ui\`) & \`window.omg\` Reference

Exact components, 58 \`<omg-icon>\` names, tokens, bridge APIs, and verified gotchas.

---

## 1. Loading, \`data-live-theme\` & Sandbox

Include the literal kit tags in \`<head>\` (OhMyGame inlines them at load; never ES-\`import\` \`/_ohmygame/ui/1/index.js\`) with \`data-live-theme\` so light/dark and palette switches update tokens in place and emit \`window\` \`omg-theme-change\` (\`{ detail: { appearance, palette } }\`) without reloading the iframe (language switches still reload):

\`\`\`html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
    <script type="module" src="/_ohmygame/ui/1/index.js" data-live-theme></script>
    <script type="module" src="panel.js"></script>
  </head>
</html>
\`\`\`

- **Host root attributes**: \`<html lang="en|zh-CN" data-appearance="light|dark" data-palette="neutral|warm|contrast">\`.
- **Originless sandbox**: \`sandbox="allow-scripts allow-forms"\`, \`null\` origin (no \`localStorage\`, cookies, or direct engine \`fetch\`; use \`Blob\` URLs for Web Workers; relative plugin assets resolve via injected \`<base>\`, excluding dotfiles).
- **Cascade & Shadow DOM**: Host tokens sit on \`:root\`, \`plugin-ui.css\` lives in \`@layer ohmygame\`, and your unlayered \`<style>\` always wins. Every \`<omg-*>\` uses open Shadow DOM—style via attributes, CSS vars, or \`::part(...)\`, never descendant selectors.
- **\`<omg-panel>\` scroll lock**: Pages containing \`<omg-panel>\` lock \`html\`/\`body\` to \`height: 100%; overflow: hidden\` so only the panel body scrolls; omit \`<omg-panel>\` on fixed-height \`home\` cards.

---

## 2. CSS Tokens & Utility Classes

- **Surfaces & fills**: \`--color-app\`, \`--color-stage\`, \`--color-surface\`, \`--color-surface-raised\`, \`--color-float\`, \`--color-fill\`, \`--color-hover\`, \`--color-selected\`, \`--color-segment\`
- **Borders & text**: \`--color-border\`, \`--color-border-strong\`, \`--color-hairline\`, \`--color-text\`, \`--color-text-secondary\`, \`--color-text-tertiary\`, \`--color-ink\`, \`--color-on-ink\`
- **Interactive & status**: \`--color-accent\`, \`--color-on-accent\`, \`--color-link\`, \`--color-focus\`, \`--color-control-thumb\`, \`--color-success\`, \`--color-warning\`, \`--color-danger\`
- **Media hues** (\`plugin-ui.css\`): \`--hue-audio\`, \`--hue-code\`, \`--hue-data\`, \`--hue-doc\`, \`--hue-image\`, \`--hue-model\`, \`--hue-video\`, \`--hue-danger\`, \`--hue-success\`, \`--hue-warning\`
- **Typography, radii, spacing & shadows**: \`--font-sans\`, \`--font-mono\`, \`--text-xs\` (11px), \`--text-sm\` (12px), \`--text-md\` (13px), \`--text-lg\` (15px), \`--text-xl\` (20px), \`--radius-sm\` (6px), \`--radius-md\` (8px), \`--radius-lg\` (12px), \`--radius-pill\`, \`--space-1\`–\`--space-6\`, \`--shadow-segment\`, \`--shadow-surface\`, \`--shadow-float\`, \`--shadow-hairline\`
- **Component custom properties**: \`--omg-accent\`, \`--omg-on-accent\`, \`--omg-label-width\` (inline inspector label column, default \`82px\`), \`--omg-log-height\`, \`--omg-image-radius\`
- **Utility classes**: \`.omg-toolbar\` (compact horizontal control strip), \`.omg-inspector\` (compact stacked inline rows), \`.omg-chip\` (compact floating badge), and \`<dl class="omg-kv">\` (\`<dt>\`/\`<dd>\`).

---

## 3. Curated 58 \`<omg-icon>\` Names (\`size="xs|sm|md|lg"\`)

Use exact names below in \`<omg-icon name="..." size="sm">\` or \`<omg-segmented>\` \`<option data-icon="...">\`:

| Category | Exact icon names |
| --- | --- |
| **Basic actions (6)** | \`plus\`, \`minus\`, \`x\`, \`check\`, \`more\`, \`search\` |
| **Navigation (7)** | \`chevron-down\`, \`chevron-up\`, \`chevron-left\`, \`chevron-right\`, \`arrow-left\`, \`arrow-right\`, \`swap\` |
| **Editing (8)** | \`refresh\`, \`reset\`, \`undo\`, \`redo\`, \`copy\`, \`duplicate\`, \`trash\`, \`pencil\` |
| **Files & integration (9)** | \`folder-open\`, \`file-plus\`, \`save\`, \`import\`, \`download\`, \`upload\`, \`external-link\`, \`paperclip\`, \`message-circle\` |
| **Creative tools (11)** | \`image\`, \`camera\`, \`pointer\`, \`hand\`, \`move\`, \`grip-vertical\`, \`brush\`, \`palette\`, \`scissors\`, \`layers\`, \`grid-lines\` |
| **View controls (8)** | \`eye\`, \`eye-off\`, \`grid\`, \`list\`, \`maximize\`, \`minimize\`, \`sliders\`, \`settings\` |
| **Playback (6)** | \`play\`, \`pause\`, \`stop\`, \`repeat\`, \`volume\`, \`mute\` |
| **Feedback (3)** | \`info\`, \`warning\`, \`help\` |

---

## 4. Custom Elements (\`/_ohmygame/ui/1/index.js\`)

All elements respect \`[hidden]\` and localize fallback labels via \`<html lang>\`.

### Layout & Icons
- \`<omg-icon name size="xs|sm|md|lg" label>\`: Solar Linear icon (\`12/14/16/20px\`, default \`md\`); decorative unless \`label\` is set.
- \`<omg-panel flush>\`: full-height shell with optional \`slot="header"\`, scrolling body, optional \`slot="footer"\`.
- \`<omg-page heading description wide>\`, \`<omg-section heading description>\`, \`<omg-stack direction gap align justify wrap>\`, \`<omg-grid min columns gap>\`, \`<omg-split side side-width>\`, \`<omg-card heading description>\`, \`<omg-list>\` + \`<omg-list-item heading description>\`, \`<omg-divider label>\`, \`<omg-path path>\`, \`<omg-empty heading description>\`.

### Navigation & Overlays
- \`<omg-tabs value aria-label>\` + direct \`<omg-tab name heading disabled>\` (event: \`omg-tab-change\`).
- \`<omg-disclosure heading open disabled>\` (event: \`omg-toggle\`).
- \`<omg-dialog heading description open size="sm|md|lg" close-label aria-label>\` (slots default, \`footer\`; cancelable \`omg-close\`).
- \`<omg-popover label open disabled size="md|sm" icon placement>\` (\`slot="trigger"\` takes text/\`<omg-icon>\` only—never nested \`<button>\` or \`<omg-button>\`).
- \`<omg-menu label open disabled size="md|sm" icon placement>\` (\`slot="trigger"\` takes text/\`<omg-icon>\` only; JS \`.items = [{ value, label, description?, disabled?, danger?, checked? }]\`; event: \`omg-select\`).
- \`<omg-tooltip content placement>\`: wraps one focusable control.

### Buttons & Compact Inspector Forms
All form elements support \`label\`, \`hint\`, \`error\`, \`disabled\`, \`aria-label\`, and **\`inline\`** (horizontal inspector row styled with \`--omg-label-width\`).
- \`<omg-button variant="secondary|primary|ghost|danger" size="md|sm" icon full disabled busy aria-label aria-pressed>\`.
- \`<omg-command-button command input variant size="md|sm" icon full disabled busy concurrent quiet error aria-label aria-pressed>\`: calls catalog \`command\`; events \`omg-command-start\`, \`omg-command-result\`, \`omg-command-error\` (\`detail.error\` is a \`string\`).
- \`<omg-input value type placeholder readonly size="md|sm" inline min max step>\`, \`<omg-textarea value rows placeholder readonly inline>\`.
- \`<omg-select value size="md|sm" inline>\` + \`<option>\` children (never native \`<select>\`; omit \`value\` or pass a valid option—never \`value=""\`).
- \`<omg-segmented value size="md|sm" inline>\` + \`<option data-icon="...">\` children (icon-only options become compact square segments with accessible labels automatically).
- \`<omg-combobox value placeholder loading manual-filter size="md|sm" inline>\` + \`<option data-keywords="...">\` (event: \`omg-query\`).
- \`<omg-radio-group value inline>\` + \`<option data-description="...">\`.
- \`<omg-switch checked inline>\`, \`<omg-checkbox checked inline>\`.
- \`<omg-slider min max step value unit inline>\`: renders live formatted value with \`unit\` in \`::part(output)\` (no duplicate readout needed).
- \`<omg-file-picker accept multiple inline choose-label drop-label clear-label rejected-label>\` (events: \`input\`, \`change\`, \`omg-reject\`).

### Feedback, Data & Media
- \`<omg-status tone>\`, \`<omg-badge tone>\`, \`<omg-banner tone heading>\`, \`<omg-progress value max label>\`, \`<omg-log empty follow>\`, \`<omg-steps>\` + \`<omg-step heading state open>\`, \`<omg-table label loading empty-label>\`, \`<omg-pagination page pages>\`.
- \`<omg-image src file alt ratio fit pixelated checker loading="lazy|eager">\`.
- \`<omg-tile heading description badge src file alt ratio fit pixelated checker selected disabled aria-label>\` (defaults to \`ratio="4/3"\` \`fit="cover"\`; pass \`fit="contain" ratio="1" checker pixelated\` for sprites; omit \`heading\` for clean thumbnail grids with \`aria-label\`).
- \`<omg-image-preview src file alt ratio fit pixelated checker open>\`.

---

## 5. Critical Runtime Gotchas

1. **Dynamic \`<option>\` sync**: \`<omg-select>\`, \`<omg-segmented>\`, \`<omg-radio-group>\`, and \`<omg-combobox>\` observe light-DOM \`<option>\` changes via \`MutationObserver\`. After \`replaceChildren(...)\`, \`await Promise.resolve()\` before reading \`.value\`.
2. **No nested button in \`slot="trigger"\`**: \`<omg-popover>\` and \`<omg-menu>\` wrap \`slot="trigger"\` inside their own \`<button>\`—slot plain text or \`<omg-icon>\` directly.
3. **\`<omg-panel>\` slots**: \`slot="header"\` / \`slot="footer"\` hide only when direct children are removed or marked \`[hidden]\`, not \`style.display = "none"\`.
4. **\`<omg-tabs>\`**: \`<omg-tab>\` must be direct children; listen for \`omg-tab-change\`.
5. **\`omg.drag\` on WebKit**: set \`user-select: none; -webkit-user-select: none; -webkit-user-drag: none; touch-action: pan-y;\` on draggable elements and \`pointer-events: none; -webkit-user-drag: none;\` on child \`<img>\`.

---

## 6. \`window.omg\` Bridge API & Exact Limits

| Method | Signature | Limits & Notes |
| --- | --- | --- |
| \`omg.call\` | \`await omg.call("<plugin>_<entry>", input?, onProgress?)\` | Full catalog name (\`-\` → \`_\`). JSON body cap **10 MB** (keep base64 ≤ ~7 MB). Paid/public/AI \`uses\` prompt user first. |
| \`omg.file\` / \`omg.fileUrl\` | \`await omg.file(path)\` → \`{ type, bytes }\`; \`await omg.fileUrl(path)\` | **Project pages only** (targets \`sandbox/\` inside Studio). **20 MB max**; excludes \`.ohmygame/chats\`. Revoke \`blob:\` URLs when done. |
| \`omg.store\` | \`get(key?)\`, \`set(key, value)\`, \`remove(key)\` | \`<host.data>/store.json\`, **1 MB max** total JSON; missing key returns \`null\`. Never pass \`undefined\` to \`set()\`. |
| \`omg.state\` | \`omg.state(summary?, state?)\` | Readable by agents via \`omg panels\`. \`summary\` ≤ 500 chars; \`state\` ≤ 64 KB JSON. |
| \`omg.subscribe\` | \`omg.subscribe(["job.finished", "chat.finished", "process.changed", "secret.changed"], fn)\` | Returns unsubscribe fn. Re-subscribing replaces the event list. |
| \`omg.attach\` / \`omg.drag\` | \`omg.attach({ name, imageUrl?, text? })\`; \`omg.drag(el, getItem)\` | Project pages only. \`imageUrl\` must be \`data:image/(png\\|jpeg\\|webp\\|gif);base64,...\` (**≤ 10 MB string**); \`text\` sliced to 2,000 chars. |
| \`omg.copy\` | \`await omg.copy(text \\| { text?, imageUrl? })\` | \`text\` rejects above **10,000 chars**; \`imageUrl\` ≤ 10 MB string. |
| \`omg.toast\` | \`omg.toast(message, { tone?, duration? })\` | Local non-blocking toast inside the iframe (\`tone\`: \`neutral\\|info\\|good\\|warning\\|bad\`, default \`2400\` ms, clamped \`800–10000\` ms). |
| \`omg.confirm\` | \`await omg.confirm({ heading, description?, confirmLabel?, cancelLabel?, danger? })\` | Local accessible modal dialog inside the iframe returning \`Promise<boolean>\` (Cancel focused automatically when \`danger: true\`; never use \`window.confirm\`). |
| \`omg.openUrl\` | \`await omg.openUrl(url)\` | Prompts host confirmation before opening \`https://\` (or loopback \`http://\`); rejects credentials, OhMyGame's own origin, and > 4,096 chars. |
| \`omg.openPage\` / \`omg.openSettings\` | \`await omg.openPage(pageId)\`; \`await omg.openSettings()\` | Jumps to another page of **this plugin** or opens its native Settings/Secrets tab (unavailable during \`plugin shot\`). |
| \`omg.menu\` / \`omg.closeMenu\` | \`omg.menu(mouseEvent \\| x, y, items)\` | Viewport-clamped context menu (\`items: [{ label, danger?, disabled?, onSelect }]\`). |
`;

const HOST_API_MD = `# Backend Entries (\`entries.mjs\`), \`host\` API, \`uses\` & AI

Read this reference when writing \`entries.mjs\`, declaring \`uses\` / \`secrets\` / \`endpoints\` / \`programs\`, running background processes or MCP servers, or calling the user's AI.

---

## 1. Entry Module Contract (\`entries.mjs\`)

Default-export an array of entry objects. Entries run inside a sandboxed Node child process (\`--permission\` restricted to plugin folder read, \`host.data\` read/write, and active \`host.project\` read/write; empty env; 15 s startup timeout; 60 s idle shutdown). Bundle runtime npm dependencies inside \`plugin/\` (\`node_modules/\` is excluded on publish).

\`\`\`js
export default [
  {
    name: "export_sheet",               // snake_case; catalog name becomes <plugin>_export_sheet
    command: ["export-sheet"],          // optional CLI words (defaults to name.split("_"))
    summary: "Pack sprites into a sheet",
    description: "Optional longer help text for CLI and MCP.",
    risk: "write",                      // "read" | "write" | "paid" | "public"
    scope: "project",                   // "project" | "global" (default: "global")
    // agents: false,                   // hide UI-private page helpers from agent MCP tools
    // provides: "image",               // optional: "image" | "video" | "audio" | "3d" (routes via omg gen)
    // modelSource: "models",           // optional (with provides): local global read entry returning data.models: [{ id, title?, description?, properties? }]
    // tool: { media: ["image"], title: { en: "Upscale", "zh-CN": "放大" } },
    positional: ["folder"],
    input: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Project-relative sprite folder", default: "assets" },
      },
    },
    examples: [{ about: "Pack default folder", input: { folder: "assets" } }], // up to 10; validated by check
    async run(input, host) {
      host.progress("Packing sprites", 0.5);
      return {
        text: "Packed 8 sprites.",
        data: { count: 8 },
        files: [],
        // links: ["https://example.com"], // optional URL strings surfaced by CLI/MCP
      };
    },
  },
];
\`\`\`

- **Reserved CLI flags (kebab-case normalized)**: Do not name \`input.properties\` keys \`json\`, \`yes\`, \`wait\`, \`noStart\` / \`no_start\` / \`no-start\`, \`start\`, \`help\`, \`version\`, or \`input\`, or collide two keys onto the same kebab-case flag.
- **\`tool\` file actions**: Setting \`tool: { media: ["image"|"video"|"audio"|"3d"], title }\` adds the entry to Canvas node context menus and image/3D viewer toolbars. Requires \`input.properties.file.type === "string"\` with all other properties optional (set \`minAppVersion\`).
- **Dynamic provider models (\`provides\` + \`modelSource\`)**: Declare \`modelSource: "<local_entry>"\` on a \`provides\` entry; the source entry returns \`{ data: { models: [{ id, title?, properties? }] } }\` and can be refreshed via \`omg plugin refresh-models <plugin>\` or self-scoped \`host.call("plugin_refresh_models", { plugin })\`.
- **\`examples\` in \`omg plugin check\`**: Every example is schema-validated; \`risk: "read"\` examples execute live (60 s timeout; inside Plugin Studio, \`scope: "project"\` examples target \`sandbox/\`). On an unlinked folder, \`check\` blocks \`host.run\` / \`host.mcp\` / \`host.process\` and saved secrets.

---

## 2. \`host\` API Reference

| Member | Signature / Behavior | Boundaries & Limits |
| --- | --- | --- |
| \`host.fetch\` | \`host.fetch(url, { method?, headers?, body?, timeoutMs?, retries?, signal?: null })\` → \`Response\` | \`https:\`, loopback \`http:\`, or exact-origin unauthenticated \`http:\` matching a configured \`manifest.endpoints\` URL. Substitutes \`{{secret:key}}\` in headers/query/pathname for matching \`secrets[key].hosts\` (HTTPS/localhost), and \`{{endpoint:id:secret}}\` in **headers only** for exact endpoint \`URL.origin\` (HTTPS/localhost). \`timeoutMs\` (1–600 s per attempt); opt-in \`retries\` (0–5 for idempotent calls; honors \`Retry-After\` ≤ 30 s); \`signal: null\` detaches from job abort for bounded 10 s cancel cleanup. Max 5 redirects, 100 MB cap. |
| \`host.hasSecret\` | \`host.hasSecret(name)\` → \`boolean\` | Read-only readiness check for a declared \`manifest.secrets\` key (supports \`optional: true\` alternative keys; never reveals secret values). |
| \`host.endpoints\` | \`readonly { id, label?, url, hasSecret }[]\` | Frozen per-run snapshot of user-configured servers when \`manifest.endpoints\` is declared (managed via \`omg plugin endpoint list\\|set\\|remove\` or native Settings). |
| \`host.save\` | \`host.save(file, bytes, { credit? })\` → abs path | Project-scoped. Writes under \`.ohmygame/media/plugins/<plugin>/<file>\`, appends to \`files\`. Optional \`credit: { source?, author?, license?, url? }\` logs \`.ohmygame/assets.json\` and appends \`CREDITS.md\` for non-CC0 licenses. |
| \`host.write\` | \`host.write(file, bytes, { credit? })\` → abs path | Project-scoped. Writes project-relative \`<file>\` (no traversal/symlink escape), appends to \`files\`, supports \`credit\`. |
| \`host.read\` / \`host.list\` | \`await host.read(file)\` → \`Uint8Array\`; \`await host.list(folder = ".")\` → \`string[]\` | Project-scoped, confined to \`host.project\`. \`host.list\` returns sorted basenames (directories end with \`/\`). |
| \`host.project\` / \`host.data\` | Absolute path strings | In Plugin Studio, \`host.project\` points to \`<studio>/sandbox/\` for \`scope: "project"\` entries and \`undefined\` for \`scope: "global"\` entries. \`host.data\` is persistent \`<home>/plugin-data/<plugin>/\`. |
| \`host.progress\` / \`host.signal\` | \`host.progress(text, fraction \\| { fraction?, prompt?: true })\`; \`AbortSignal\` | \`text\` ≤ 4,096 chars (keeps OAuth URLs intact). Pass \`{ prompt: true }\` for interactive CLI prompts (e.g. device-code login URLs) streamed live over SSE. |
| \`host.which\` | \`host.which(program, { all? })\` → \`string \\| string[] \\| null\` | Resolves declared \`programs\` (\`find\` supports \`@node\`, \`@data/<rel>\`, \`PATH\`, and \`*\` version wildcards newest-first). \`all: true\` returns every match in priority order. |
| \`host.run\` | \`host.run(program, args?, { timeoutMs?, background?, env?, at?, progress?, cwd? })\` | Spawns declared \`programs\` (no shell; \`OMG_*\`, \`HOME\`, \`GIT_*\`, \`SSH_ASKPASS\` blocked in \`env\`). \`at\` pins a specific binary path returned by \`host.which(program, { all: true })\`. Returns \`{ exitCode, output, stdout, stderr }\` (40k tail) or \`{ started: true, pid }\`. Default 120 s (max 30 min). |
| \`host.mcp\` | \`host.mcp({ program, args?, env?, timeoutMs? }, method, params?)\` | Speaks stdio MCP to declared \`programs\`: \`"tools/list"\`, \`"tools/call"\`, \`"resources/list"\`, or \`"resources/read"\`. Pooled per \`(cwd, program, args, env)\`; init 60 s, call 10 min (max 60 min), idle 10 min. |
| \`host.process\` | \`start(id, program, args?, { env?, cwd?, at?, replace?, ready?: { pattern? \\| port? \\| url?, timeoutMs? } })\`, \`stop(id)\`, \`get(id)\`, \`list()\` | Managed background processes (max **4** running per plugin), scoped by entry \`scope\`. \`ready\` takes at most one probe (30 s–5 min; \`url\` uses \`redirect: "manual"\`). Emits \`process.changed\`; retains 200 redacted log lines; auto-stops on project close, disable, uninstall, or shutdown. |
| \`host.call\` | \`host.call(entry, input?)\` → \`CallResult\` | Calls own entries, self-scoped \`plugin_refresh_models\`, or \`manifest.uses\` (max depth 8). Refuses \`localOnly\`, \`risk: "secret"\`, global \`risk: "write"\`, chat control (\`chat_send_now\`, \`chat_stop\`, \`chat_delete\`, \`chat_undo\`, \`chat_export\`), and \`mode: "bypass"\`. |

- **Sandbox-safe CLI rule**: Wrap external or networked CLIs in \`entries.mjs\` (\`programs\` + \`host.run\` / \`host.mcp\` / \`host.fetch\`) rather than instructing agents to run raw shell commands in a \`SKILL.md\`.

---

## 3. Discovering & Using Built-In Catalog Entries (\`uses\`)

Never guess catalog entry names—discover exact names, schemas, and risks via \`omg --help\` and \`omg <group> <command> --help\` (or \`omg schema <entry>\`).

- **Global read-only** (safe on all places): \`usage_stats\`, \`jobs_list\`, \`community\`, \`community_comment_list\`, \`community_creator\`, \`plugin_market\`, \`skill_market\`, \`project_list\`, \`project_templates\`, \`project_examples\`, \`models\`, \`panels\`
- **Project-scoped** (\`place: "project"\` pages or \`scope: "project"\` entries only): \`project_assets\`, \`project_files\`, \`canvas_boards\`, \`canvas_read\`, \`canvas_edit\`, \`canvas_gen\`, \`play\`, \`playtest_list\`, \`image_crop\`, \`image_grid\`, \`gen_image\`, \`gen_audio\`, \`gen_video\`, \`gen_3d\`
- **Project pages only via \`omg.call\`**: \`file_write\`, \`file_new\` (marked \`agents: false\`; use \`host.write\` inside \`entries.mjs\`).

**Scope rule**: Global pages (\`sidebar\`, \`settings\`, \`home\`) have no active project—never call \`scope: "project"\` entries from them.

---

## 4. Using the User's AI (\`ai_answer\` & Panel Chats)

Plugins reuse the user's configured agent without separate API keys (prompts once per plugin to allow AI):

- **Single-turn Q&A (\`ai_answer\`)**: Add \`"ai_answer"\` to \`uses\`, call \`omg.call("ai_answer", { prompt })\` or \`host.call("ai_answer", { prompt })\` → \`{ text }\` (global scope, no tools, ≤ 20,000 chars, 3 min timeout).
- **Panel-scoped project chats**: Add \`["chat_start", "chats", "chat_send", "chat_show"]\` to \`uses\` on a \`place: "project"\` page. OhMyGame automatically scopes \`panel: "<plugin>/<page>"\` on \`chat_start\`, \`chats\`, \`chat_send\`, and \`chat_later\`, and refuses \`mode: "bypass"\`. Capture \`chat.id\` from \`chat_start\` / \`chats\` and pass \`{ chat: id }\` to \`chat_send\` and \`chat_show\`.
`;

/** All files in `.agents/skills/ohmygame-plugin/`, keyed by path relative to that Skill folder. */
export function pluginSkillFiles(): Record<string, string> {
  return {
    "SKILL.md": SKILL_MD,
    "references/ui-design.md": UI_DESIGN_MD,
    "references/plugin-ui.md": PLUGIN_UI_MD,
    "references/host-api.md": HOST_API_MD,
  };
}

/** Writes all managed authoring Skill files into a new or forked Plugin Studio and records their initial SHA-256 digests. */
export function writePluginSkillFiles(projectRoot: string): void {
  const skillRoot = path.join(projectRoot, PLUGIN_SKILL_DIR);
  const hashes: Record<string, string> = {};
  for (const [relative, content] of Object.entries(pluginSkillFiles())) {
    const dest = path.join(skillRoot, relative);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    hashes[relative] = sha256(content);
  }
  writeSyncState(projectRoot, hashes);
}

/**
 * Refreshes `.agents/skills/ohmygame-plugin/` in place if the project already carries it, while preserving any file
 * whose on-disk SHA-256 differs from the last managed hash written by OhMyGame (user edits are never silently clobbered).
 */
export function syncPluginSkill(projectRoot: string): { updated: string[]; preserved: string[] } {
  const skillRoot = path.join(projectRoot, PLUGIN_SKILL_DIR);
  if (!existsSync(path.join(skillRoot, "SKILL.md"))) return { updated: [], preserved: [] };

  const { state, unreadable } = readSyncState(projectRoot);
  if (unreadable) return { updated: [], preserved: [] };
  const nextHashes: Record<string, string> = { ...state.files };
  const updated: string[] = [];
  const preserved: string[] = [];
  let dirtyHashes = false;

  for (const [relative, latest] of Object.entries(pluginSkillFiles())) {
    const dest = path.join(skillRoot, relative);
    const latestHash = sha256(latest);
    const current = existsSync(dest)
      ? (() => {
          try {
            return readFileSync(dest, "utf8");
          } catch {
            return undefined;
          }
        })()
      : undefined;
    const currentHash = current !== undefined ? sha256(current) : undefined;
    const managedHash = state.files[relative];

    if (currentHash === latestHash) {
      if (managedHash !== latestHash) {
        nextHashes[relative] = latestHash;
        dirtyHashes = true;
      }
      continue;
    }

    // If a managed hash was recorded previously and the on-disk content diverged from it, the user edited this file: preserve it.
    if (currentHash !== undefined && managedHash && currentHash !== managedHash) {
      preserved.push(relative);
      continue;
    }

    try {
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, latest);
      nextHashes[relative] = latestHash;
      dirtyHashes = true;
      updated.push(relative);
    } catch {
      // Non-fatal: read-only workspace or concurrent edit.
    }
  }

  if (dirtyHashes) {
    try {
      writeSyncState(projectRoot, nextHashes);
    } catch {
      // Non-fatal: preserve workspace operation even if .ohmygame is read-only.
    }
  }
  return { updated, preserved };
}

/** Short per-chat digest of Plugin Studio authoring instructions plus on-disk Skill files for ACP resume refresh. */
export function pluginStudioDigest(projectRoot: string, options: { relativeFolder: string; usesMcp: boolean }): string {
  const hash = createHash("sha256");
  hash.update(pluginAuthoringInstructions(options), "utf8");
  const skillRoot = path.join(projectRoot, PLUGIN_SKILL_DIR);
  for (const relative of Object.keys(pluginSkillFiles())) {
    hash.update(`\0${relative}\0`, "utf8");
    try {
      hash.update(readFileSync(path.join(skillRoot, relative), "utf8"), "utf8");
    } catch {
      // Missing optional reference file contributes empty content.
    }
  }
  return hash.digest("hex").slice(0, 16);
}
