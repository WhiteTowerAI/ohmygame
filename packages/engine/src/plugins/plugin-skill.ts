// The authoring Skill (`.agents/skills/ohmygame-plugin/`) and workspace `AGENTS.md` notes shipped to Plugin Studio
// workspaces (`omg new --kind plugin`, and auto-synced by `project_plugin`).
// Structured with progressive disclosure: a lean procedural SKILL.md plus focused references loaded on demand.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_PLUGIN_CATEGORIES, PLUGIN_CATEGORIES, type PluginCategoryGroup } from "@omg/protocol";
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
  `This project builds a standalone OhMyGame plugin inside \`plugin/\`. Treat it like a shippable mini-app or indie web tool—not a bare form or quick demo: craft its UI like a polished web product, design a crisp full-bleed \`64×64\` app-icon \`plugin/assets/icon.svg\`, write clear bilingual (\`en\` + \`zh-CN\`) manifest copy, set 1–${MAX_PLUGIN_CATEGORIES} Discover \`categories\` (primary first), and visually inspect light and dark renders before finishing. Follow \`.agents/skills/ohmygame-plugin/SKILL.md\` and its \`references/\` to reshape starter files to fit the plugin, run \`omg plugin check plugin\` after changes, \`omg plugin dev plugin --yes\` once if unlinked, \`omg plugin shot <name>\` whenever it has a page, and \`omg plugin publish plugin\` only when asked. Keep all plugin files inside \`plugin/\`.`;

/** The folder path inside a plugin project where the meta-skill lives. */
export const PLUGIN_SKILL_DIR = path.join(PROJECT_SKILLS, "ohmygame-plugin");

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
description: Design, build, visually inspect, and publish OhMyGame plugins (omg-plugin.json, panels, sidebar apps, icons, entries, Skills). Use when creating, reshaping, upgrading, styling, or debugging a plugin in plugin/ or whenever asked to build an OhMyGame plugin, panel, or tool.
---

# Crafting an OhMyGame Plugin

Build every plugin inside \`plugin/\` as a **shippable mini-software or indie web product** inside OhMyGame—never a bare debug form or boilerplate toolbar widget.

## Product Quality Bar

1. **Web-app grade UI**: Treat the iframe as a full creative viewport with a clear visual centerpiece, clean hierarchy, responsive narrow + wide layouts, an alive first-open state, and native light/dark harmony. Default to \`<omg-panel flush>\` or custom body layout—no forced fixed header/footer bars.
2. **App-icon grade mark**: Craft \`plugin/assets/icon.svg\` on a full-bleed \`64×64\` rounded tile with layered filled shapes that read cleanly at both \`16px\` (Dock tabs / sidebar) and \`56px\` (Discover / Builder headers).
3. **Deep OhMyGame integration**: Persist durable state in \`omg.store\` (theme/language switches reload the iframe), publish live selection via \`omg.state(...)\` so chat agents inspect it with \`omg panels\`, react to \`omg.subscribe(...)\`, and support \`omg.drag\` / \`omg.attach\` / \`omg.copy\` when moving assets or snippets to chat.
4. **Storefront-ready packaging**: Write concise, user-benefit bilingual (\`en\` + \`zh-CN\`) copy in \`omg-plugin.json\`, set **1–${MAX_PLUGIN_CATEGORIES} \`categories\`** (primary first), include \`about\` for rich plugins and \`try\` prompts for agent-facing plugins, keep \`uses\` / \`secrets\` / \`programs\` minimal, and add \`examples\` in \`entries.mjs\`.

## Reference Guides (Load On Demand)

- **Building or styling any page or icon** → read [references/ui-design.md](references/ui-design.md) and [references/plugin-ui.md](references/plugin-ui.md) first.
- **Writing \`entries.mjs\`, \`uses\`, \`programs\` / \`host.process\` / \`host.mcp\`, or calling user AI (\`ai_answer\` / panel chats)** → read [references/host-api.md](references/host-api.md) first.

## Workflow

### 1. Choose the Shape & Commit to a 4-Line Design Brief

Reshape or delete starter files that do not fit:

- **Pure UI app (no CLI / agent commands)**:
  - Delete \`plugin/entries.mjs\` and omit \`"entries"\` if \`omg.store\`, \`omg.file\`, \`omg.call\` (via \`uses\`), \`omg.attach\`, and \`omg.copy\` cover everything.
  - If the page needs Node fs/network/secret helpers that chat agents shouldn't invoke, keep \`plugin/entries.mjs\` and set \`agents: false\` on those entries.
  - Omit \`"skills"\` unless agents genuinely need a multi-step workflow guide.
- **Choose \`pages[].place\`**:
  - \`"project"\`: per-project Dock workbench acting on the open game (asset/sprite/FX/level/palette studio, inspector, companion).
  - \`"sidebar"\`: global full-page app in the main sidebar outside any single project (dashboard, feed, library, cross-project tool).
  - \`"settings"\`: configuration view under Settings › Plugins (skip if the plugin only needs \`secrets\` or \`programs\`, which OhMyGame renders automatically).
  - \`"home"\`: compact \`240px\`-tall glanceable card on Home.
- **Headless CLI / agent / engine tool**: delete \`plugin/pages/\` and omit \`"pages"\`; ship \`"entries"\` (and \`"skills"\` / \`"templates"\` when valuable).

**Before editing any page**, write a 4-line design brief:
1. **Visual centerpiece**: What dominates the viewport above the fold (live Canvas, split before/after stage, SVG dial/chart, cover gallery, timeline)?
2. **Chrome & layout**: Default = **no \`slot="header"\`** (\`<omg-panel flush>\` or custom scrolling body; justify explicitly if a search/browse grid truly needs a sticky header/footer), plus narrow (\`380px\`) vs wide (\`960px+\`) structure for its \`place\`.
3. **Accent & elevation**: One signature accent hue paired with OhMyGame's light/dark surface tokens.
4. **Alive first-open state**: What renders immediately on load (real data or an interactive built-in sample—never a blank form).

### 2. Implement Cleanly Inside \`plugin/\`

- Bundle third-party runtime dependencies inside \`plugin/\` (\`node_modules/\` is excluded on publish; total publishable files and packed archive ≤ **50 MB** and ≤ **5,000 files and folders**).
- Author \`plugin/assets/icon.svg\` using the 64×64 icon rules in [references/ui-design.md](references/ui-design.md).
- Keep stylesheets consolidated—edit existing rules cleanly instead of appending overriding \`<style>\` blocks across iterations.

### 3. Validate & Link

1. \`omg plugin check plugin\` — validates manifest, files, icons, schemas, \`uses\`, size, and runs \`risk: "read"\` \`examples\`. Fix every error and advisory warning.
2. \`omg plugin dev plugin --yes\` once if not yet linked — hot-reloads entries, pages, icon, and manifest edits on save.

### 4. Visual & Functional QA Loop (Required for Pages)

1. Run \`omg plugin shot <name>\` (and \`--language zh-CN\` / \`--language en\` to verify localized copy). It defaults to each \`place\`'s real dimensions (\`1040×720\` sidebar, \`480×720\` project, \`480×240\` home, \`720×420\` settings), captures both \`-light.png\` and \`-dark.png\`, and reports script errors, failed calls, and native \`<select>\` warnings.
2. For responsive \`project\` / \`sidebar\` pages, also capture the opposite width (e.g. \`--width 380\` compact Dock and \`--width 960\` expanded).
3. **Open and inspect the PNGs as images** against the falsifiable visual checks in [references/ui-design.md](references/ui-design.md). Fix every contrast, layout, wrapping, or detail flaw and re-shoot until clean.

### 5. Publish (Only When Asked)

Bump \`version\` for updates, verify \`omg plugin check plugin\` passes clean, then run \`omg plugin publish plugin\` (requires \`omg github login\`; preview before \`--yes\`).

## omg-plugin.json Essentials

\`\`\`json
${JSON.stringify(SAMPLE_MANIFEST, null, 2)}
\`\`\`

- **Identifiers**: \`name\`, \`pages[].id\`, and \`programs\` keys must match \`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$\` (start with \`a-z\`, no \`--\` or trailing \`-\`; \`name\` ≤ 40 chars, cannot be \`"plugin"\` or collide with built-in commands). \`secrets\` keys must be camelCase alphanumeric (\`^[a-zA-Z][a-zA-Z0-9]*$\`—no \`_\` or \`-\`).
- \`version\`, optional \`minAppVersion\` (semver when relying on newer host capabilities).
- Localized human-facing text (\`displayName\` ≤ 60, \`description\` ≤ 500, \`about\` ≤ 1,500, \`try\` ≤ 3 × 200, page \`title\` ≤ 40, \`secrets[].title\` ≤ 60, secret/program \`about\` ≤ 400): plain English string or \`{ "en": "...", "zh-CN": "..." }\` (\`en\` required).
- \`icon\`: relative \`.svg\`, \`.png\`, or \`.webp\` (≤ 64 KB). \`homepage\`: optional \`https://\` URL (≤ 300 chars).
- \`categories\`: pick **1–${MAX_PLUGIN_CATEGORIES}** canonical IDs with the **primary category first** (determines the plugin's shelf on Discover \`All\`; secondary tags make it discoverable under other groups and sections). Groups: ${CATEGORY_GUIDE}. For single-vendor AI model plugins, put \`"model"\` first plus a media tag if applicable (e.g. \`["model", "audio"]\`); for multi-provider model routers, use \`["gateway"]\`.
- \`entries\`: relative \`.mjs\`/\`.js\` path. \`uses\`: up to 50 catalog entry names invoked via \`host.call\` or \`omg.call\`.
- \`pages\`: up to 8 \`{ id, place, file, title?, area? }\` (\`area\`: \`left | center | right | bottom\`, only on \`place: "project"\`).
- \`secrets\`: \`{ apiKey: { title?, about, hosts: ["api.example.com"] } }\`. \`programs\`: \`{ id: { about, find: ["bin", "@node", "@data/tool"] } }\`. \`skills\`: folder of \`<name>/SKILL.md\`. \`templates\`: folder of \`<id>/template.json\`. \`web\`: \`{ when, match?: { file?, json?, prefix }, build, folder }\` (\`build\` is this plugin's local \`snake_case\` entry \`name\`). \`agents\`: up to 5 ACP agent declarations.

## Platform Invariants

- **Never render native \`<select>\`**: macOS WebKit opens an OS Aqua popup; always use \`<omg-select>\`.
- **Host attributes & reloads**: \`<html>\` carries \`lang\` (\`"en"\` / \`"zh-CN"\`), \`data-appearance\` (\`"light"\` / \`"dark"\`), and \`data-palette\` (\`"neutral"\` / \`"warm"\` / \`"contrast"\`). Switching any of them reloads the iframe—keep durable state in \`omg.store\`.
- **Kit loading & sandbox**: Load the literal \`<head>\` tags from [references/plugin-ui.md](references/plugin-ui.md) with \`type="module"\` page scripts. Pages run in an originless sandbox—use \`Blob\` URLs for Web Workers.
`;

const UI_DESIGN_MD = `# Designing Software-Grade Plugin Pages & Icons

Treat every plugin page as a **focused standalone web app or creative utility** inside OhMyGame—matching OhMyGame's light/dark theme tokens while expressing its own domain-specific layout, visual centerpiece, and accent identity.

---

## 1. Layout Archetypes & Real Host Sizes by \`place\`

| \`place\` | Host container size | Default \`shot\` | Layout architecture |
| --- | --- | --- | --- |
| \`"sidebar"\` | Full window (\`480px–1400px+\`) | \`1040×720\` | Standalone web app using \`<omg-panel flush>\` or normal scrolling \`body\` with \`padding: clamp(16px, 3vw, 32px)\`. Multi-column grids above \`820px\` (hero + metrics, cover gallery, master-detail split) that stack cleanly below \`500px\`. Place filters/switchers in flow rather than heavy fixed bars. |
| \`"project"\` | Dock panel (\`360–520px\`, expands to \`900px+\`) | \`480×720\` | Tactile sidecar studio. Lead with the interactive stage—never bury it under 3 rows of pickers. Use \`<omg-panel flush>\` and expand to a 2-column stage + inspector above \`~780–840px\`. Reserve \`slot="header"\` / \`slot="footer"\` strictly for search-and-browse grids with a docked selection drawer. Do not repeat the Dock tab title as a giant banner on narrow panels. |
| \`"home"\` | Hard-clipped **\`240px\` tall** | \`480×240\` | Glanceable, self-contained summary with 1–2 direct actions. Omit \`<omg-panel>\` (avoid inner scroll traps) and keep content cleanly within \`240px\` height. |
| \`"settings"\` | Hard-clipped **\`420px\` tall** | \`720×420\` | Structured configuration via \`<omg-page>\`, \`<omg-section>\`, \`<omg-steps>\`, \`<omg-card>\`, and \`<dl class="omg-kv">\`. |

---

## 2. Visual Craft Dimensions

### A. Visual Centerpiece First
Decide what dominates above the fold before placing buttons or forms:
- Analytics / tracker → live dial/clock hero + visual activity heatmap + ranked distribution bars.
- Creative utility / image / audio tool → interactive Canvas stage with real-time split before/after handle or waveform scrubber.
- Browser / feed → aspect-locked cover cards with clean metadata hierarchy and crisp hover/selected states.
- Companion / scene → full-bleed pixel or vector canvas stage with direct pointer interaction.

Group secondary knobs inside \`<omg-disclosure>\`, \`<omg-popover>\`, or \`<omg-dialog>\` so the primary stage stays uncluttered.

### B. Surface Elevation Ladder & Dual-Theme Color System

**Critical light-mode elevation trap**: In OhMyGame's light theme, \`--color-app\` and \`--color-surface-raised\` share the exact same hex (\`#f2f2f2\`), whereas \`--color-surface\` is pure \`#ffffff\` and \`--color-stage\` is \`#fafafa\`. In dark theme, \`--color-app\` (\`#141414\`) < \`--color-stage\` (\`#181818\`) < \`--color-surface\` (\`#1c1c1c\`) < \`--color-surface-raised\` (\`#242424\`).

Use one of these two **contrast-safe surface pairings**:
1. **Panel/studio base (default)**: \`--color-surface\` background + \`--color-surface-raised\` cards (\`1px solid var(--color-border)\`) + \`--color-stage\` recessed wells/canvases.
2. **Full-page dashboard (\`sidebar\`)**: \`--color-stage\` or \`--color-app\` backdrop + \`--color-surface\` elevated cards (\`1px solid var(--color-border)\` and \`var(--shadow-surface)\`). **Never** place \`--color-surface-raised\` cards directly on \`--color-app\` (zero contrast in light mode).

**One signature accent hue (WebKit-safe)**:
Do **not** use CSS \`light-dark()\` (unsupported on macOS 13–14.3 WKWebView). Branch accent ink colors with \`:root[data-appearance="light"]\`:

\`\`\`css
:root {
  --brand: #14b8a6;
  --brand-ink: #5eead4;
  --omg-accent: var(--brand); /* styles omg-checkbox, omg-switch, omg-slider, links */
}
:root[data-appearance="light"] {
  --brand: #0d9488;
  --brand-ink: #0f766e;
}
.hero {
  background: color-mix(in srgb, var(--brand) 12%, var(--color-stage));
  border: 1px solid color-mix(in srgb, var(--brand) 22%, var(--color-border));
}
.accent-text { color: var(--brand-ink); }
\`\`\`

**Canvas & dynamic SVG dual-theme rule**:
- Never branch on \`window.matchMedia("(prefers-color-scheme: dark)")\`—it breaks whenever the user overrides Settings › Appearance independently of macOS theme. Always read \`document.documentElement.dataset.appearance === "dark"\`.
- Canvas 2D cannot parse \`var(--...)\` strings directly. Resolve tokens via \`getComputedStyle(document.documentElement).getPropertyValue("--color-text").trim()\` and scale backing buffers by \`window.devicePixelRatio\` inside a \`ResizeObserver\`.

**Button restraint**: At most **one** \`variant="primary"\` button per view; use default (\`secondary\`) or \`ghost\` for supporting actions and \`size="sm"\` inside dense rows/cards. Never hardcode \`#ffffff\` or \`#111111\` backgrounds, decorative rainbow gradients, or heavy blurred shadows.

### C. Typography, Spacing & Narrow-Dock (\`360px\`) Safety
- **Hierarchy**: Hero numbers/titles at \`clamp(22px, 4.5vw, 36px)\` (\`font-weight: 600\`, \`letter-spacing: -0.03em\`, \`line-height: 1.15\`, \`font-variant-numeric: tabular-nums\`); section headings \`14px–16px\` (\`600\`); body \`var(--text-md)\` (\`13px\`); metadata \`var(--text-sm)\` / \`var(--text-xs)\` in \`--color-text-secondary\`.
- **Rhythm**: \`clamp(14px, 3.5vw, 28px)\` outer breathing room, \`16px–24px\` section gaps, \`8px–12px\` group gaps, consistent radii (\`--radius-md\`, \`--radius-lg\`, or \`16px–20px\` hero frames).
- **Fluid overflow safety**: Put \`min-width: 0\` on flex/grid children, \`overflow-wrap: anywhere\` on filenames/titles, \`flex-wrap: wrap\` on button rows (\`<omg-button>\` uses \`white-space: nowrap\`), and cap \`<omg-segmented>\` to 2–4 short options (≤ 8 Latin / ≤ 4 CJK chars) so options never silently scroll off-screen.
- **Scroll container safety**: Inside \`<omg-panel flush>\`, avoid locking inner wrappers to \`height: 100%; overflow: hidden\` on narrow viewports (\`< 720px\`)—switch back to \`height: auto; overflow: visible\` so compact Dock panels stay scrollable without clipping lower controls.
- **Custom HTML vs Shadow DOM**: Build custom hero stages, stat tiles, split grids, and canvas frames with semantic HTML + OhMyGame CSS tokens, and drop in \`<omg-*>\` components for forms, selects, buttons, modals, and menus. Never write descendant selectors into \`<omg-*>\` shadow trees or add \`border\` to \`<omg-card>\` without clearing its inset \`box-shadow\`.

### D. Alive First-Open State & Edge Cases
- Load real project/engine data immediately on open.
- For file-transform tools (image/audio/shader/curve/card editors), **render an interactive built-in sample on first open** so sliders and previews respond immediately, then swap seamlessly when the user picks or drops their own file.
- Provide real loading, empty (\`<omg-empty>\` with a direct CTA), and inline error states (\`--color-danger\`)—never blank white voids or raw stack traces.

---

## 3. App-Icon Craft (\`plugin/assets/icon.svg\`)

Icons render at \`16×16\` (Dock tabs, sidebar nav, \`+\` menu, \`@\` mentions), \`22×22\` (project rail), \`24×24\` inside a \`40×40\` tile (Discover / Mine cards), and \`40×40\` inside a \`56×56\` tile (detail & Builder headers)—loaded inside an \`<img>\` tag (\`data:image/svg+xml;base64,...\`).

1. **Full-bleed \`64×64\` rounded tile**: Use \`viewBox="0 0 64 64"\` with \`<rect width="64" height="64" rx="14" fill="url(#bg)"/>\` — never shrink to \`x="2" y="2" width="20" height="20"\` on \`24×24\`, which wastes 17% of the tile and looks tiny at \`16px\`.
2. **Self-contained SVG only**: Because icons load in \`<img>\`, **never** use \`currentColor\`, CSS \`var(--...)\`, \`<text>\`, external URLs, \`<script>\`, or \`<feGaussianBlur>\` filters (blur clips poorly at \`16px\`). Use explicit hex/opacity gradients and crisp offset tonal shapes.
3. **Rich dual-theme-safe background**: Pair two harmonious gradient stops vivid enough to pop on both light and dark surfaces (avoid near-black tiles that vanish in dark mode) with a subtle inner rim (\`stroke="#ffffff" stroke-opacity="0.22"\`).
4. **Bold, sculpted filled shapes (not thin wireframes)**: At \`16×16\`, \`4px\` in a \`64×64\` grid = \`1px\` on screen. Keep the emblem centered inside \`x:12..52, y:12..52\`, make primary filled shapes **≥ \`8px\` thick**, any strokes **≥ \`5px\`**, and negative-space gaps **≥ \`4px\`**. Layer 2–4 clean filled shapes with tonal facets (base shape + brighter top facet + subtle dark depth offset) rather than thin monochrome outlines. Keep SVG under 4 KB (or ship a crisp \`128×128\`–\`256×256\` \`.png\`/\`.webp\` ≤ 64 KB).

Reference structure (layered filled facets—adapt motif and palette to your plugin, do not clone verbatim):
\`\`\`xml
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="bg" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#6366f1" />
      <stop offset="100%" stop-color="#4338ca" />
    </linearGradient>
    <linearGradient id="front" x1="16" y1="14" x2="48" y2="50" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#ffffff" />
      <stop offset="100%" stop-color="#e0e7ff" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="14" fill="url(#bg)" />
  <rect x="1" y="1" width="62" height="62" rx="13" stroke="#ffffff" stroke-opacity="0.22" stroke-width="1.5" />
  <!-- Sculpted layered mark: depth shadow + secondary tonal card + bold primary shape -->
  <rect x="22" y="16" width="28" height="28" rx="7" fill="#1e1b4b" fill-opacity="0.28" transform="translate(0 3)" />
  <rect x="22" y="14" width="28" height="28" rx="7" fill="#a5b4fc" fill-opacity="0.78" />
  <rect x="14" y="22" width="28" height="28" rx="7" fill="url(#front)" />
  <circle cx="28" cy="36" r="6" fill="#4f46e5" />
</svg>
\`\`\`

---

## 4. Falsifiable Visual QA Checks

Open every PNG generated by \`omg plugin shot\` as an image and verify every check passes:

1. **Above-the-fold focus**: The primary visual centerpiece occupies ≥ 50% of the initial viewport height, with ≤ 1 compact control strip above it (and zero \`slot="header"\` toolbar unless it is a search/browse grid).
2. **Light vs dark parity**: Compare \`-light.png\` and \`-dark.png\` side-by-side—card boundaries, borders, secondary labels, accent inks, and \`<canvas>\` / \`<svg>\` drawings are clearly distinct in **both** themes (no invisible light-mode cards on \`#f2f2f2\`, no dark-only canvas fills).
3. **Narrow & wide geometry**: At \`380px\` (and \`960px+\` / \`1040px\` for responsive pages, \`240px\` height for \`home\`, \`420px\` height for \`settings\`), confirm zero horizontal overflow, zero clipped lower controls, zero awkward single-word button wraps, zero badges obscuring thumbnail subjects, and zero duplicate panel titles.
4. **Zero runtime noise**: \`omg plugin shot\` outputs no script errors, failed calls, or native \`<select>\` warnings.
5. **Icon silhouette**: Inspect \`assets/icon.svg\` paths to verify full-bleed \`64×64\` tile, self-contained colors (no \`currentColor\` / \`var()\`), centered \`12..52\` bounds, and ≥ \`4px\` negative-space gaps.
`;

const PLUGIN_UI_MD = `# Plugin UI Kit (\`sdk/plugin-ui\`) & \`window.omg\` Reference

Exact components, CSS custom properties, runtime bridge APIs, and verified gotchas for OhMyGame plugin pages.

---

## 1. Loading, Sandbox & Cascade

Include the literal kit tags in \`<head>\` (OhMyGame inlines them at load; do not ES-\`import\` \`/_ohmygame/ui/1/index.js\`) and load your page script with \`type="module"\` so \`window.omg\` and custom elements are ready:

\`\`\`html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
    <script type="module" src="/_ohmygame/ui/1/index.js"></script>
    <script type="module" src="panel.js"></script>
  </head>
</html>
\`\`\`

- **Host root attributes**: OhMyGame sets \`lang\` (\`"en"\` | \`"zh-CN"\`), \`data-appearance\` (\`"light"\` | \`"dark"\`), and \`data-palette\` (\`"neutral"\` | \`"warm"\` | \`"contrast"\`) on \`document.documentElement\`.
- **Originless sandbox**: \`sandbox="allow-scripts allow-forms"\` with \`null\` origin (no \`localStorage\`, cookies, or direct engine \`fetch\`). Relative assets resolve via an injected \`<base>\` tag (dot-prefixed files are never served). Create Web Workers from \`Blob\` URLs.
- **Cascade & native elements**: Host tokens are unlayered on \`:root\`, \`plugin-ui.css\` lives in \`@layer ohmygame\`, and your \`<style>\` is unlayered (always overrides cleanly). Bare \`<input>\`, \`<textarea>\`, \`<input type="checkbox">\`, and \`<input type="radio">\` are pre-styled by \`plugin-ui.css\`; bare \`<select>\` is forbidden.
- **\`<omg-panel>\` scroll lock**: When a page contains \`<omg-panel>\`, \`plugin-ui.css\` sets \`html:has(omg-panel) { height: 100% }\` and \`body:has(omg-panel) { height: 100%; padding: 0; overflow: hidden }\`, so only \`<omg-panel>\`'s inner body scrolls. Without \`<omg-panel>\`, \`body\` scrolls normally with \`padding: var(--space-4)\` (\`16px\`; set \`body { padding: 0 }\` for custom full-bleed layouts).
- **Shadow DOM boundary**: Every \`<omg-*>\` element encapsulates markup in Shadow DOM—never target internal nodes with descendant selectors (use attributes, CSS vars, or \`::part(...)\`).

---

## 2. CSS Custom Properties

### Host-Injected on \`:root\` (light/dark + user palette adaptive)
- **Surfaces & fills**: \`--color-app\`, \`--color-stage\`, \`--color-surface\`, \`--color-surface-raised\`, \`--color-fill\`, \`--color-hover\`, \`--color-selected\`, \`--color-segment\`
- **Borders & hairlines**: \`--color-border\`, \`--color-border-strong\`, \`--color-hairline\`
- **Text & ink**: \`--color-text\`, \`--color-text-secondary\`, \`--color-text-tertiary\`, \`--color-ink\`, \`--color-on-ink\`
- **Interactive & status**: \`--color-accent\`, \`--color-on-accent\`, \`--color-link\`, \`--color-focus\`, \`--color-control-thumb\`, \`--color-success\`, \`--color-warning\`, \`--color-danger\`
- **Shadows**: \`--shadow-segment\`, \`--shadow-surface\`, \`--shadow-float\`
- **Typography**: \`--font-sans\`, \`--font-mono\`, \`--text-xs\` (11px), \`--text-sm\` (12px), \`--text-md\` (13px), \`--text-lg\` (15px)
- **Radii & spacing**: \`--radius-sm\` (6px), \`--radius-md\` (8px), \`--radius-lg\` (12px), \`--space-1\` (4px), \`--space-2\` (8px), \`--space-3\` (12px), \`--space-4\` (16px), \`--space-6\` (24px)
- **Scrollbars**: \`--scrollbar-thumb\`, \`--scrollbar-thumb-hover\`

### Extra Tokens in \`plugin-ui.css\`
- **Media/semantic hues** (dual-theme adaptive): \`--hue-audio\`, \`--hue-code\`, \`--hue-data\`, \`--hue-doc\`, \`--hue-image\`, \`--hue-model\`, \`--hue-video\`, \`--hue-danger\`, \`--hue-success\`, \`--hue-warning\`
- **Scale & motion**: \`--text-xl\` (20px), \`--weight-regular\` (400), \`--weight-medium\` (500), \`--weight-semibold\` (600), \`--radius-pill\` (999px), \`--ease-out\`, \`--duration-fast\` (120ms), \`--duration-base\` (200ms), \`--shadow-hairline\`
- **Author-configurable component vars**:
  - \`--omg-accent\` & \`--omg-on-accent\`: tint for links, checked \`omg-checkbox\` / \`omg-switch\` / \`omg-radio-group\`, \`omg-slider\`, and busy \`omg-status\` spinner.
  - \`--omg-log-height\`: max height of \`<omg-log>\` (default \`280px\`).
  - \`--omg-image-radius\`: border radius of \`<omg-image>\` (default \`var(--radius-lg)\`).

---

## 3. Custom Elements (\`/_ohmygame/ui/1/index.js\`)

All elements respect \`[hidden]\`. Built-in fallback labels localize automatically via \`<html lang>\`.

### Layout
- \`<omg-panel flush>\`: full-height shell with optional \`slot="header"\` sticky bar, scrolling default body, optional \`slot="footer"\` docked bar. Use \`flush\` for zero body padding/gap.
- \`<omg-page heading description wide>\`: centered \`720px\` column (or full width with \`wide\`); slots \`brand\`, \`actions\`, default.
- \`<omg-section heading description>\`: titled group; slots \`actions\`, default.
- \`<omg-stack direction="column|row" gap="0|1|2|3|4|6" align="start|center|end|stretch|baseline" justify="start|center|end|between" wrap>\`.
- \`<omg-grid min="150" columns gap="0|1|2|3|4|6">\`: equal-column CSS Grid (\`min\` default \`150\` px).
- \`<omg-split side="start|end" side-width="240">\`: sidebar (\`slot="sidebar"\`) + main slot; stacks automatically below \`2 × side-width + 32px\` (~512px by default).
- \`<omg-card heading description>\`: raised surface card (outlined with inset \`box-shadow\`, not \`border\`); slots \`actions\`, default.
- \`<omg-list>\` + \`<omg-list-item heading description>\`: hairline-divided rows; slots \`leading\` (40px thumb if \`omg-image\`), default, \`actions\`.
- \`<omg-divider label>\`, \`<omg-path path>\`, \`<omg-empty heading description>\` (slots \`icon\`, default actions), and \`<dl class="omg-kv">\` (\`<dt>\` / \`<dd>\`).

### Navigation & Overlays
- \`<omg-tabs value aria-label>\` + direct \`<omg-tab name heading disabled>\` children. Event: \`omg-tab-change\` (\`detail: { value }\`, bubbles, not composed).
- \`<omg-disclosure heading open disabled>\`: collapsible group. Event: \`omg-toggle\` (\`detail: { open }\`).
- \`<omg-dialog heading description open close-label>\`: native modal with focus trap; slots default, \`footer\`. Cancelable event: \`omg-close\` (\`detail: { reason: "escape" | "backdrop" | "button" }\`).
- \`<omg-popover label open disabled placement="bottom-start|bottom-end|top-start|top|bottom">\`: non-modal floating panel; slots \`trigger\` (**text/icon only—never a nested \`<button>\` or \`<omg-button>\`**), default. Event: \`omg-toggle\`.
- \`<omg-menu label open disabled placement="bottom-start|bottom-end|top-start|top|bottom">\`: action menu; \`slot="trigger"\` (**text/icon only—no nested button**; renders no automatic chevron), JS prop \`.items = [{ value, label, description?, disabled?, danger?, checked? }]\`. Events: \`omg-toggle\`, \`omg-select\` (\`detail: { value }\`).
- \`<omg-tooltip content placement="top|bottom|top-start|bottom-start|bottom-end">\`: wraps one focusable control.

### Buttons & Forms (forms support \`label\`, \`hint\`, \`error\`, \`disabled\`, \`aria-label\`)
- \`<omg-button variant="secondary|primary|ghost|danger" size="md|sm" icon full disabled busy>\`: suppresses clicks while \`disabled\` or \`busy\`.
- \`<omg-command-button command input variant="secondary|primary|ghost|danger" size="md|sm" icon disabled busy concurrent quiet error>\`: invokes full catalog name \`command\` on click (note: does not support \`full\`); \`.input\` JS prop overrides \`input\` JSON attr; \`.run()\` triggers programmatically. Events: cancelable \`omg-command-start\` (\`detail: { command, input }\`), \`omg-command-result\` (\`detail: { command, result }\`), cancelable \`omg-command-error\` (\`detail: { command, error }\` where \`error\` is a **\`string\`**, not an \`Error\`).
- \`<omg-input value type="text|search|password|number|email|url" placeholder readonly size="md|sm" min max step>\`: \`.value\` (string), \`.checkValidity()\`, emits \`input\` & \`change\`.
- \`<omg-textarea value rows placeholder readonly>\`: \`.value\`, emits \`input\` & \`change\`.
- \`<omg-select value size="md|sm">\` + light-DOM \`<option>\` children: custom dropdown replacing native \`<select>\`; \`.value\`, emits \`input\` & \`change\`.
- \`<omg-segmented value>\` + \`<option>\` children: segmented control (keep \`width: auto\` to center its inline-flex track); \`.value\`, emits \`input\` & \`change\`.
- \`<omg-radio-group value>\` + \`<option data-description="...">\` children: radio list; \`.value\`, emits \`input\` & \`change\`.
- \`<omg-combobox value placeholder loading manual-filter empty-label loading-label>\` + \`<option data-keywords="...">\`: searchable pick; \`.value\`, readonly \`.query\`; emits \`omg-query\` (\`{ query }\`), \`input\` & \`change\`.
- \`<omg-switch checked>\`, \`<omg-checkbox checked>\`: boolean \`.checked\`, emits \`input\` & \`change\`.
- \`<omg-slider min max step value>\`: numeric \`.value\` (\`number\`), emits \`input\` & \`change\`; already renders its live numeric value in \`::part(output)\` on the right (avoid adding a duplicate readout beside it).
- \`<omg-file-picker accept multiple choose-label drop-label clear-label rejected-label>\`: readonly \`.files\` (\`File[]\`), \`.clear()\`; emits \`input\`, \`change\`, and \`omg-reject\` (\`detail: { files, reason: "accept" | "multiple" }\`).

### Feedback, Data & Media
- \`<omg-status tone="neutral|good|warning|bad|busy">\`, \`<omg-badge tone="neutral|info|good|warning|bad">\`, \`<omg-banner tone="info|good|warning|bad" heading>\` (\`slot="actions"\`), \`<omg-progress value max label>\` (omit \`value\` for indeterminate).
- \`<omg-log empty follow>\` (\`.text\`), \`<omg-steps>\` + direct \`<omg-step heading state="pending|current|done|error" open>\` (\`slot="summary"\`).
- \`<omg-table label loading empty-label>\`: JS props \`.columns = [{ key, heading, align?, width? }]\`, \`.rows = [{ key, cells: Record<string, string | Node> }]\`.
- \`<omg-pagination page pages disabled label previous-label next-label>\`: event \`omg-page-change\` (\`detail: { page }\`).
- \`<omg-image src file alt ratio fit="contain|cover" pixelated checker>\`: \`file\` reads project file (project pages only, ≤ 20 MB); defaults to \`fit="contain"\`.
- \`<omg-tile heading description badge src file alt ratio fit pixelated checker selected disabled>\`: clickable media card (\`slot="media"\` overrides image); **defaults to \`ratio="4/3"\` and \`fit="cover"\`**.
- \`<omg-image-preview src file alt label close-label ratio fit pixelated checker open>\`: thumbnail opening modal preview; cancelable \`omg-close\`.

---

## 4. Critical Runtime Gotchas

1. **Dynamic \`<option>\` sync (\`<omg-select>\`, \`<omg-segmented>\`, \`<omg-radio-group>\`, \`<omg-combobox>\`)**: Light-DOM \`<option>\` children sync asynchronously via \`MutationObserver\`. After \`replaceChildren(...)\`, \`await Promise.resolve()\` before reading \`.value\`. Never put an empty \`value=""\` attribute on \`<omg-select>\` (it disables first-option fallback and renders a blank trigger); omit \`value\` or set a valid option value.
2. **\`<omg-popover>\` & \`<omg-menu>\` \`slot="trigger"\`**: The component renders \`slot="trigger"\` *inside* its own \`<button>\`. Slot plain text or a decorative \`<svg>\`/\`<span>\`—never \`<omg-button>\` or \`<button>\`.
3. **\`<omg-tile>\` for sprites & transparent art**: Explicitly pass \`fit="contain" ratio="1" checker pixelated\` (otherwise it crops to \`4/3\` \`cover\`). Clicking a tile does not auto-toggle \`selected\`; update it in your click handler.
4. **\`<omg-panel>\` auto-hiding slots**: \`slot="header"\` and \`slot="footer"\` collapse only when direct slotted children are absent or have the \`[hidden]\` attribute—not \`style.display = "none"\`.
5. **\`<omg-tabs>\`**: \`<omg-tab>\` must be direct children (no wrapper \`<div>\`); listen for \`omg-tab-change\`, not \`change\`.
6. **\`<omg-command-button>\`**: Non-\`concurrent\` command buttons disable each other while running. Once \`btn.input = obj\` is set, it overrides the \`input\` attribute until cleared with \`btn.input = undefined\`. \`omg-command-error\`'s \`detail.error\` is a \`string\`.
7. **\`<omg-file-picker>\`**: Cancelling or dropping rejected files keeps prior \`.files\` and fires no \`change\` (listen for \`omg-reject\`).
8. **\`<omg-table>\` \`Node\` cells**: Passing a DOM \`Node\` moves it into light DOM—never reuse the same \`Node\` across two cells or clear \`table.innerHTML\`.
9. **\`<omg-dialog>\` footer slot**: Renders whenever any element is slotted into \`slot="footer"\` (even \`[hidden]\`).
10. **\`omg.drag\` WebKit guard**: Put \`user-select: none; -webkit-user-select: none; -webkit-user-drag: none; touch-action: pan-y;\` on draggable elements (and \`pointer-events: none; -webkit-user-drag: none;\` on child \`<img>\`) so WebKit does not hijack pointer capture with native image drag or text selection.

---

## 5. \`window.omg\` Bridge API & Exact Limits

| Method | Signature & Behavior | Limits & Gotchas |
| --- | --- | --- |
| \`omg.call\` | \`await omg.call("<plugin>_<entry>", input?, onProgress?)\` → \`{ text, data?, files?, links? }\` | Full catalog name (\`-\` → \`_\`). \`onProgress\` receives \`{ message?, fraction? }\`. Paid/public/AI \`uses\` prompt user first; declining rejects. HTTP JSON body cap: **10 MB** (keep base64 payloads ≤ ~7 MB). |
| \`omg.file\` / \`omg.fileUrl\` | \`await omg.file(path)\` → \`{ type, bytes: ArrayBuffer }\`; \`await omg.fileUrl(path)\` → \`blob:\` URL | **Project pages only** (rejects on \`sidebar\`/\`settings\`/\`home\`). **20 MB max**; excludes \`.ohmygame/chats\`. Revoke \`blob:\` URLs with \`URL.revokeObjectURL\`. |
| \`omg.store\` | \`get(key?)\`, \`set(key, value)\`, \`remove(key)\` | Shared flat JSON map (\`{ [key]: value }\`) at \`<host.data>/store.json\`. **1 MB max** total JSON; key 1–200 chars. Missing key resolves to **\`null\`** (not \`undefined\`). Never pass \`undefined\` to \`set()\` (acts as a read). |
| \`omg.state\` | \`omg.state(summary?, state?)\` (fire-and-forget) | Readable by agents via \`omg panels\`. \`summary\` ≤ **500 chars**; \`state\` ≤ **64 KB** JSON. Call whenever selection or active view changes. |
| \`omg.subscribe\` | \`const off = omg.subscribe(["job.finished", "chat.finished", "process.changed", "secret.changed"], ({ type, data }) => ...)\` | Payloads: \`job.finished\` → \`{ entry, status, subject?, files, project? }\`; \`chat.finished\` → \`{ chat, project? }\`; \`process.changed\` → \`{ id, program, status, pid?, exitCode?, signal?, stopped?, project? }\`; \`secret.changed\` → \`{ key, configured }\` (booleans only, plugin-private). Project pages hear their project (+ own \`process.changed\`/\`secret.changed\`); global pages hear all projects with \`data.project\`. Re-subscribing the same function replaces its event list. |
| \`omg.attach\` | \`await omg.attach({ name, imageUrl?, text? })\` | Project pages only. Requires \`imageUrl\` and/or non-blank \`text\`. \`imageUrl\` must be \`data:image/(png\\|jpeg\\|webp\\|gif);base64,...\` (**≤ 10 MB string**, ~7.5 MB raw; no \`blob:\` or SVG); \`text\` silently sliced to **2,000 chars**. |
| \`omg.drag\` | \`const off = omg.drag(el, () => ({ name, imageUrl?, text? }) \\| null)\` | Cross-iframe pointer-capture drag into project chat/canvas (6 px threshold). Same item validation as \`omg.attach\`; add WebKit drag CSS (Gotcha #10). |
| \`omg.copy\` | \`await omg.copy(text \\| { text?, imageUrl? })\` | Writes clipboard via host (\`imageUrl\` wins if both set). Same \`imageUrl\` cap (**≤ 10 MB string**); \`text\` **rejects** above **10,000 chars**. |
| \`omg.openUrl\` | \`await omg.openUrl(url)\` | Prompts the user with a host confirmation dialog showing the full URL before opening in the browser (for OAuth sign-in or docs). Allows \`https://\` (plus local loopback \`http://\` on the host machine); rejects credentials, OhMyGame's own origin/port, and lengths above **4,096 chars**. |
| \`omg.openPage\` / \`omg.openSettings\` | \`await omg.openPage(pageId)\`; \`await omg.openSettings()\` | Navigates within OhMyGame to another declared page of **this same plugin** (in Plugin Studio, switches Dock tabs cleanly), or opens this plugin's native Settings/Secrets tab (\`omg.openSettings()\`). Unavailable during \`omg plugin shot\`. |
| \`omg.menu\` / \`omg.closeMenu\` | \`omg.menu(mouseEvent, items)\` or \`omg.menu(x, y, items)\` (\`items: [{ label, danger?, disabled?, onSelect }]\`) | Viewport-clamped context menu (calls \`mouseEvent.preventDefault()\` automatically); requires \`plugin-ui.css\` for \`.omg-menu\`. |
`;

const HOST_API_MD = `# Backend Entries (\`entries.mjs\`), \`host\` API, \`uses\` & AI

Read this reference when writing \`entries.mjs\`, declaring \`uses\` or \`programs\`, running background processes/MCP servers, or calling the user's AI.

---

## 1. Entry Module Contract (\`entries.mjs\`)

Default-export an array of entry objects. Entries run inside an isolated Node child process (\`--permission\` scoped strictly to plugin folder read, \`host.data\` read/write, and active \`host.project\` read/write; empty environment; 15 s start timeout; 60 s idle shutdown). Bundle runtime npm dependencies inside \`plugin/\` (\`node_modules/\` is excluded on publish).

\`\`\`js
export default [
  {
    name: "export_sheet",               // snake_case; catalog name becomes <plugin>_export_sheet
    command: ["export-sheet"],          // optional CLI words (defaults to name.split("_"))
    summary: "Pack sprites into a sheet",
    description: "Optional longer help text for CLI and MCP.",
    risk: "write",                      // "read" | "write" | "paid" | "public"
    scope: "project",                   // "project" | "global" (default: "global")
    // agents: false,                   // hide UI-only page helpers from agent MCP tools
    // provides: "image",               // optional: "image" | "video" | "audio" | "3d" (routes via omg gen)
    // modelSource: "models",           // optional (with provides): local global read-only entry returning data.models: [{ id, title?, properties? }] for omg plugin refresh-models
    // tool: { media: ["image"], title: { en: "Upscale", "zh-CN": "放大" } },
    positional: ["folder"],             // optional positional CLI args (must exist in input.properties)
    input: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Project-relative sprite folder", default: "assets" },
      },
    },
    examples: [{ about: "Pack default folder", input: { folder: "assets" } }], // up to 10; validated by check
    async run(input, host) {
      host.progress("Packing sprites", 0.5);
      return { text: "Packed 8 sprites.", data: { count: 8 }, files: [] };
    },
  },
];
\`\`\`

- **Reserved CLI flags (kebab-case normalized)**: Do not name \`input.properties\` keys \`json\`, \`yes\`, \`wait\`, \`noStart\` / \`no_start\` / \`no-start\`, \`start\`, \`help\`, \`version\`, or \`input\`, and avoid distinct keys that normalize to the same kebab-case flag (e.g. \`fooBar\` and \`foo_bar\`).
- **Return value**: Plain string or \`{ text, data?, files?, links? }\`. Paths written via \`host.save\` / \`host.write\` and returned by nested \`host.call\` merge into \`files\` automatically.
- **\`tool\` file actions**: Require \`input.properties.file.type === "string"\` and all other inputs optional; surfaces on Canvas node context menus and the image viewer toolbar.
- **\`examples\` in \`omg plugin check\`**: Every example is schema-validated; \`risk: "read"\` examples execute live (60 s timeout; \`scope: "project"\` examples skip outside a project). On an **unlinked** folder, \`check\` blocks \`host.run\`/\`host.mcp\`/\`host.process\` and saved secrets—link with \`omg plugin dev\` first when read examples need them.

---

## 2. \`host\` API Reference

| Member | Signature / Behavior | Boundaries & Limits |
| --- | --- | --- |
| \`host.fetch\` | \`host.fetch(url, { method?, headers?, body? })\` → \`Response\` | \`https:\` only (plus loopback \`http:\`, or exact-origin unauthenticated \`http:\` for user-configured \`manifest.endpoints\`). Substitutes \`{{secret:key}}\` in **headers, query params, and pathname only** for matching \`secrets[key].hosts\` over HTTPS/localhost, and \`{{endpoint:id:secret}}\` in **headers only** for that endpoint's exact \`URL.origin\` over HTTPS/localhost. Up to **5** redirects (secrets stripped on cross-host/origin hops or protocol changes). Max response **100 MB**. |
| \`host.hasSecret\` | \`host.hasSecret(name)\` → \`boolean\` | Read-only check whether a secret declared in \`manifest.secrets\` is currently configured (never exposes secret values; always \`false\` during \`omg plugin check\` on unlinked folders). |
| \`host.endpoints\` | \`readonly { id, label?, url, hasSecret }[]\` | Frozen per-run snapshot of user-configured endpoints when \`manifest.endpoints\` is declared (managed by \`omg plugin endpoint list\\|set\\|remove\` or Settings; always \`[]\` during \`omg plugin check\` on unlinked folders, never exposes raw secrets). |
| \`host.save\` | \`host.save(file, bytes, { credit? })\` → abs path | Project-scoped. Writes under \`.ohmygame/media/plugins/<plugin>/<file>\`, appends to result \`files\`. Optional \`credit: { source?, author?, license?, url? }\` records \`.ohmygame/assets.json\` and appends \`CREDITS.md\` for non-CC0 licenses. |
| \`host.write\` | \`host.write(file, bytes, { credit? })\` → abs path | Project-scoped. Writes directly to project-relative \`<file>\` (refuses traversal/symlink escape), appends to \`files\`, supports \`credit\`. |
| \`host.read\` / \`host.list\` | \`await host.read(file)\` → \`Uint8Array\`; \`await host.list(folder = ".")\` → \`string[]\` | Project-scoped, async, confined inside \`host.project\`. \`host.list\` returns sorted entry basenames inside \`folder\` (not prefixed by \`folder\`); directories end with \`/\`. |
| \`host.project\` / \`host.data\` | Absolute path strings | \`host.project\` is \`undefined\` outside a project. \`host.data\` is persistent \`<home>/plugin-data/<plugin>/\` (where \`store.json\` is a flat \`{ [key]: value }\` JSON object), readable/writable via \`node:fs\`. |
| \`host.progress\` / \`host.signal\` | \`host.progress(text, detail?)\`; \`AbortSignal\` | \`text\` bounded to 4,096 chars (keeps OAuth URLs intact); \`detail\` takes \`fraction\` (\`0..1\`) or \`{ fraction?, prompt?: true }\` (streams CLI prompts live over SSE); \`host.signal\` aborts on cancel. |
| \`host.which\` | \`host.which(program, { all? })\` → \`string \\| string[] \\| null\` | Resolves declared \`programs\`, checking user overrides, \`@node\`, \`@data/<rel>\`, \`PATH\`, and wildcard paths newest-first. |
| \`host.run\` | \`host.run(program, args?, { timeoutMs?, background?, env?, at?, progress?, cwd? })\` | Spawns declared \`programs\` (no shell, \`OMG_*\` stripped). Returns \`{ exitCode, output, stdout, stderr }\` (**40,000 chars** rolling tail each) or \`{ started: true, pid }\` when \`background: true\`. Default timeout **120 s** (max **30 min**). Set \`progress: false\` if output may contain sensitive strings. |
| \`host.mcp\` | \`host.mcp({ program, args?, env?, timeoutMs? }, "tools/list" \\| "tools/call", params?)\` | Speaks stdio MCP to declared \`programs\`, pooled per \`(cwd, program, args, env)\`. Init **60 s**, call default **10 min** (max **60 min**), idle **10 min**. |
| \`host.process\` | \`start(id, program, args?, { env?, cwd?, at?, replace?, ready?: { pattern? \\| port? \\| url?, timeoutMs? } })\`, \`stop(id)\`, \`get(id)\`, \`list()\` | Engine-managed background processes scoped by calling entry's \`scope\`. Max **4** running per plugin. \`ready\` accepts at most one probe (default **30 s**, max **5 min**). Retains **200** redacted log lines (40 KB). Emits \`process.changed\` to this plugin's pages. Auto-stops on project close, disable, uninstall, or engine stop. |
| \`host.call\` | \`host.call(entry, input?)\` → \`CallResult\` | Calls own entries, self-scoped \`plugin_refresh_models\`, or \`manifest.uses\` (max depth **8**). Refuses \`localOnly\`, \`risk: "secret"\`, global \`risk: "write"\`, and chat-control entries. Escalations (\`paid\`, \`public\`, \`ai\`) prompt in chat and fail outside chat. |

- **Sandbox-safe CLI rule**: Wrap external or networked CLIs that coding agents need in \`entries.mjs\` (\`programs\` + \`host.run\` / \`host.mcp\` / \`host.fetch\`) rather than telling agents to run raw shell commands in a \`SKILL.md\`. Sandboxed agents (such as Codex) block network and loopback proxy sockets in their shell, whereas catalog entries execute on the engine host and work uniformly across CLI and \`omg mcp\`.

---

## 3. Discovering & Using Built-In Catalog Entries (\`uses\`)

Do **not** guess catalog entry names or inspect engine binaries—discover exact names, inputs, and risk levels with:
- \`omg --help\` and \`omg <group> --help\`
- \`omg <group> <command> --help\`

### Common Safe \`uses\` Entries
- **Global read-only** (safe on \`sidebar\`/\`home\`/\`settings\` and \`project\` pages):
  \`usage_stats\`, \`jobs_list\`, \`community\`, \`community_comment_list\`, \`community_creator\`, \`plugin_market\`, \`skill_market\`, \`project_list\`, \`project_templates\`, \`project_examples\`, \`models\`, \`panels\`
- **Project-scoped** (use **only** on \`place: "project"\` pages or \`scope: "project"\` entries):
  \`project_assets\`, \`project_files\`, \`canvas_boards\`, \`canvas_read\`, \`canvas_edit\`, \`canvas_gen\`, \`play\`, \`playtest_list\`, \`image_crop\`, \`image_grid\`, \`gen_image\`, \`gen_audio\`, \`gen_video\`, \`gen_3d\`
- **Project pages only via \`omg.call\`**: \`file_write\`, \`file_new\` (marked \`agents: false\`, so \`host.call\` from chat fails; use \`host.write\` inside \`entries.mjs\`).

**Critical scope rule**: Global pages (\`sidebar\`, \`settings\`, \`home\`) have **no active project**. Never call \`scope: "project"\` entries (such as \`project_assets\` or \`chat_*\`) from a global page.

---

## 4. Using the User's AI (\`ai_answer\` & Panel Chats)

Plugins reuse the user's configured agent without asking for separate API keys (prompts once per plugin to allow AI):

- **Single-turn Q&A (\`ai_answer\`)**: Add \`"ai_answer"\` to \`uses\`, call \`omg.call("ai_answer", { prompt })\` or \`host.call("ai_answer", { prompt })\` → \`{ text }\`. Global scope, no tools, max **20,000** char prompt, **3 min** timeout—ideal for naming, copywriting, summarizing, or structured JSON snippets.
- **Panel-scoped project chats**: Add \`["chat_start", "chats", "chat_send", "chat_show"]\` to \`uses\` on a \`place: "project"\` page.
  - **Important**: OhMyGame auto-scopes \`panel: "<plugin>/<page>"\` on \`chat_start\` and \`chats\`, **not** on \`chat_send\` or \`chat_show\`. Always capture \`chat.id\` from \`chat_start\` (or \`chats\`) and pass explicit \`{ chat: id }\` to \`chat_send\` and \`chat_show\`.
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


/** Refreshes `.agents/skills/ohmygame-plugin/` in place if the project already carries it. */
export async function syncPluginSkill(projectRoot: string): Promise<void> {
  const skillRoot = path.join(projectRoot, PLUGIN_SKILL_DIR);
  if (!existsSync(path.join(skillRoot, "SKILL.md"))) return;
  for (const [relative, latest] of Object.entries(pluginSkillFiles())) {
    const dest = path.join(skillRoot, relative);
    const current = await readFile(dest, "utf8").catch(() => "");
    if (current !== latest) {
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, latest).catch(() => {});
    }
  }
}
