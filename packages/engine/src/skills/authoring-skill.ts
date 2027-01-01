// The authoring Skill (`.agents/skills/ohmygame-skill/`) and workspace `AGENTS.md` notes shipped to Skill Studio
// workspaces (`omg new --kind skill`, `omg skill studio`, and auto-synced by `project_skill`).
// Structured with progressive disclosure: a concise procedural SKILL.md plus focused references loaded on demand.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SKILL_CATEGORY_IDS } from "@omg/protocol";
import { PROJECT_SKILLS } from "./library.ts";

const CATEGORY_LIST_MD = SKILL_CATEGORY_IDS.map((id) => `\`${id}\``).join(", ");

/** Workspace instructions written to `AGENTS.md` at the root of every Skill Studio project. */
export const SKILL_STUDIO_NOTES =
  `This project authors one or more standard Agent Skills inside \`skills/<name>/SKILL.md\`. Replace the starter \`skills/my-skill/\` folder with a fitting slug matching frontmatter \`name\`, keep \`description\` under 300 characters (stating what it does, when to trigger, and what to skip), set 1–3 standard \`metadata.ohmygame-categories\` slugs (${CATEGORY_LIST_MD}), put deep references/scripts beside \`SKILL.md\`, and keep human-facing docs (\`README.md\`, \`cover.*\`, \`metadata.ohmygame-*\`) separate from agent instructions. Follow \`.agents/skills/ohmygame-skill/SKILL.md\` and its \`references/\`, run \`omg skill check skills\` after edits, test in \`sandbox/\` / Sandbox Lab, and only link globally (\`omg skill dev skills --mode on-demand --yes\`) or publish (\`omg skill publish <name>\`) when the user explicitly asks. Keep all scratch experiments in \`sandbox/\`.`;

/** The folder path inside a Skill Studio project where the meta-skill lives. */
export const SKILL_AUTHORING_DIR = path.join(PROJECT_SKILLS, "ohmygame-skill");

const SKILL_MD = `---
name: ohmygame-skill
description: Design, author, validate, and test standard Agent Skills in OhMyGame Skill Studio (skills/<name>/SKILL.md, references, scripts, collections, metadata, and Sandbox Lab). Use when creating, refining, auditing, or troubleshooting a Skill in skills/.
---

# Crafting an OhMyGame Skill

Build every Skill inside \`skills/<name>/\` as a **focused, portable [Agent Skills](https://agentskills.io) package** that triggers accurately, stays lean on tokens, and measurably improves agent output over a baseline run.

## Quality Bar

1. **Crisp trigger contract**: Write \`description\` in 1–2 sentences (**under 300 characters**, hard max 1,024) covering **what it does**, **when agents should trigger it without being named**, and—when confusion is likely—**what to skip**.
2. **Progressive disclosure**: Keep \`SKILL.md\` scannable and procedural (~100–300 lines). Move reference tables, long examples, style guides, and helper scripts into \`references/\`, \`assets/\`, and \`scripts/\`, linked by relative path with explicit "Read when…" routing.
3. **Human vs agent separation**: Write \`SKILL.md\` strictly for coding agents. Always tag 1–3 standard \`metadata.ohmygame-categories\` slugs so Discover categorizes the Skill properly instead of listing it under "More". Put human storefront copy in \`README.md\` (plus matching \`README.<locale>.md\` such as \`README.zh-CN.md\` when authoring for another language), optional 3:2 artwork in \`cover.webp\`/\`cover.png\`, and localized titles/summaries under \`metadata:\`. Skill Studio previews the best matching human README for the UI language and lets authors switch to \`SKILL.md\` or other READMEs—keep edits to \`README*.md\` aligned with the operational behavior in \`SKILL.md\`.
4. **Verified behavior**: Pass \`omg skill check skills\` (MCP: \`skill_check\`) cleanly and validate natural triggering, non-triggering near-misses, and baseline delta in the Sandbox Lab.

## Reference Guides (Load On Demand)

- **Writing triggers, body structure, scripts, art-style rules, or collections** → read [references/authoring-guide.md](references/authoring-guide.md).
- **Setting localized titles, categories, \`README.md\`, \`cover.*\`, global linking, or GitHub publishing** → read [references/metadata-and-packaging.md](references/metadata-and-packaging.md).
- **Designing Lab test cases, A/B baseline checks, or diagnosing trigger misses** → read [references/sandbox-lab.md](references/sandbox-lab.md).

## Workflow

### 1. Lock the Contract & Replace the Starter Scaffold

Before writing prose, pin down:
- **Outcome**: What concrete failure mode or quality gap does this Skill solve?
- **Positive triggers**: 2–3 natural user requests that should load it without \`@mention\`.
- **Negative triggers**: 1–2 nearby requests that must **not** trigger it.
- **Verification**: How an agent verifies its own output before finishing.

Then rename \`skills/my-skill/\` to a descriptive lowercase slug (\`[a-z0-9-]\`, ≤ 64 chars, never \`ohmygame\`), match frontmatter \`name\` to the folder name, and replace all starter boilerplate.

### 2. Author Cleanly Inside \`skills/<name>/\`

- Keep every file inside \`skills/<name>/\` a regular file (**no symlinks**, ≤ 20 MB and ≤ 5,000 files per Skill).
- Quote YAML strings whenever they contain \`: \`, \`#\`, quotes, or special characters so strict YAML parsers accept \`SKILL.md\`.
- Never embed API keys, tokens, or machine-specific absolute paths (\`/Users/...\`, \`C:\\Users\\...\`) in Markdown or scripts.
- Keep all scratch prototypes, playtest files, and generated experiments in \`sandbox/\`—never inside \`skills/\`.
- **Discover categories**: Always include \`metadata.ohmygame-categories\` with 1–3 space-separated slugs from ${CATEGORY_LIST_MD} (never comma-separated or YAML lists; audio/SFX skills use \`assets\` / \`feel\`).
- **Visual identity**: Skills intentionally have **no \`icon\` field** (unlike plugins). Do **not** invent \`icon.svg\` or call \`omg project icon\` / \`omg project cover\` in a Skill Studio. Use \`metadata.ohmygame-categories\` and an optional root \`cover.webp\`/\`cover.png\` instead (see [references/metadata-and-packaging.md](references/metadata-and-packaging.md)).

### 3. Validate After Every Edit

Run \`omg skill check skills\` (or MCP \`skill_check\` with \`{ "folder": "skills" }\`) and fix every error and relevant warning before finishing. If the Skill includes helper scripts in \`scripts/\`, execute them on sample inputs in \`sandbox/\` to verify they run cleanly.

### 4. Iterate with Sandbox Lab Feedback

When the user shares Lab feedback (natural trigger miss, false positive, weak output, or baseline comparison):
- **Trigger miss / false positive**: tighten \`description\` trigger phrasing rather than bloating the body.
- **Wrong or shallow output**: add concrete rules, edge cases, worked examples, or verification steps to \`SKILL.md\` / \`references/\`.

### 5. Link or Publish Only When Explicitly Asked

- **Preview / link globally** (zero-token default): \`omg skill dev skills --mode on-demand --yes\` (only when asked; \`--mode always\` only if the user wants it active in every project automatically).
- **Publish to Discover**: \`omg skill publish <name> --folder skills\` (or pass multiple names with \`--repository\`, \`--title\`, \`--description\` for a collection; preview first without \`--yes\`, and only run when asked).
`;

const AUTHORING_GUIDE_MD = `# Authoring High-Signal Agent Skills

## 1. Writing \`description\` (Always-On Token Budget)

Agents carry every active Skill's \`name\` and \`description\` on every turn and load the \`SKILL.md\` body only when triggered.

- **Target length**: 1–2 sentences, **under 300 characters** (~60–80 tokens). Hard limit: 1,024 characters.
- **Formula**: \`<Action & domain scope>: <key techniques/outputs>. Use when <natural triggers>. Skip <common look-alikes>.\`
- **Quote YAML safely**: Whenever \`description\` (or any \`metadata\` value) contains \`: \`, \`#\`, \`"\`, \`'\`, leading/trailing spaces, or starts with \`[\`, \`{\`, \`>\`, \`|\`, wrap it in double quotes (\`description: "Design, balance, and audit..."\`).
- **Avoid**: Vague slogans ("Helps you build great games"), duplicating built-in \`ohmygame\` CLI docs, or listing every sub-rule inside \`description\`.

## 2. Body Structure & Progressive Disclosure

Keep \`SKILL.md\` focused on **decisions, workflow, and guardrails** (~100–300 lines, well under 4,000 tokens).

1. **Routing / Scope Table** (when the Skill covers multiple modes): map user intent → focused steps and which \`references/<topic>.md\` file to open.
2. **Concrete Workflow & Invariants**: numbered steps with exact thresholds, units, acceptance checks, and explicit anti-patterns.
3. **One Worked Example**: a crisp before/after or input→output example beats three paragraphs of abstract advice.
4. **Verification Checklist**: falsifiable checks the agent must run before declaring done.
5. **Supporting Files**:
   - \`references/*.md\`: deep domain formulas, engine-specific snippets, full checklists, or large tables—always tell the agent **when** to read each file.
   - \`scripts/*\`: deterministic checks, math simulators, or asset transforms. Document exact CLI arguments, expected stdout/stderr, exit codes, and failure modes.
   - \`assets/*\`: reusable templates, palettes, or reference images referenced by relative path.

**Never** link from \`SKILL.md\` or \`references/*.md\` to top-level \`README*.md\`, \`cover.*\`, or \`preview/\`—OhMyGame strips those showcase files during \`stageSkills()\` so agents will not find them at runtime.

## 3. Common Game-Dev Skill Archetypes

- **Design / Genre / Economy Skill**: lock core loop, pacing curves, failure modes, and a headless math/playtest verification check. Keep engine/medium flexible unless the Skill explicitly targets one engine.
- **Art-Style Skill**: document recurring visual traits (measured palette hexes vs approximate targets, linework, shading/lighting, proportions, texture, camera perspective, pixel/detail density, and consistency breakers), store reference images inside \`assets/\` with relative links, and instruct passing them as reference images with a text-only fallback when a model lacks image input.
- **Game-Feel / QA Skill**: diagnose concrete defects via \`omg play\` / screenshots / state snapshots first, apply targeted fixes matched to mechanics (hitstop, screen shake, anticipation, audio/visual sync), and re-verify.
- **Workflow / Script Skill**: keep scripts self-contained using standard runtime primitives (Node/Python/POSIX sh) without assuming global npm packages, network access, or hardcoded user paths (remember Codex runs inside a network-isolated sandbox).

## 4. Authoring a Collection

To ship several complementary Skills together:
- Create sibling folders \`skills/<skill-a>/SKILL.md\` and \`skills/<skill-b>/SKILL.md\`.
- Give each Skill a **non-overlapping** trigger scope so agents pick the right one cleanly.
- Cross-link shared material via \`../<sibling-name>/<path>\`. Every referenced sibling file must exist, and linked siblings must be published together in the same collection.
`;

const METADATA_AND_PACKAGING_MD = `# Storefront Metadata, Human Docs, and Publishing

## 1. Optional \`metadata:\` Keys in \`SKILL.md\`

Keep top-level \`name\` (slug) and \`description\` canonical for coding agents. Add optional flat string keys under \`metadata:\` for localized UI display and Discover categorization (compliant with [agentskills.io](https://agentskills.io)):

\`\`\`yaml
---
name: hit-feel
description: "Diagnose and upgrade combat hit feel (hitstop, screen shake, flash, knockback, audio sync) in 2D/3D games. Skip UI-only or narrative tasks."
metadata:
  ohmygame-title: Hit Feel
  ohmygame-title-zh-CN: 打击感调优
  ohmygame-description-zh-CN: 通过顿帧、震屏、闪白与受击反馈提升战斗打击感。
  ohmygame-categories: feel testing
---
\`\`\`

- \`ohmygame-title\` / \`ohmygame-title-<locale>\`: localized title (≤ 120 chars; e.g. \`zh-CN\`, \`ja\`, \`ko\`).
- \`ohmygame-description\` / \`ohmygame-description-<locale>\`: localized human summary (≤ 500 chars).
- \`version\` *(optional, per agentskills.io)*: human-readable display version string (e.g. \`"1.2.0"\`, ≤ 64 chars). Never required—\`omg skill publish\` automatically creates dated GitHub Releases (\`YYYY.MM.DD\`), and marketplace updates track content hashes per Skill.
- \`ohmygame-categories\`: **recommended on every Skill** (required for Discover grouping so the Skill does not fall into "More") — 1–3 space-separated slugs (up to 5 read; never commas or YAML lists). Standard marketplace category IDs:
  - **Design**: \`genres\`, \`levels\`, \`story\`
  - **Art & Assets**: \`art-style\`, \`assets\` (audio/SFX/music asset workflows also use \`assets\` and/or \`feel\`)
  - **Engineering**: \`engines\`, \`feel\`
  - **QA & Launch**: \`testing\`, \`publishing\`

## 2. Human-Facing Showcase Files (Stripped from Agent Sessions)

OhMyGame's \`stageSkills()\` strips top-level \`README*.md\`, \`cover.*\`, and \`preview/\` before handing a Skill to any coding agent—so they add **0 tokens** to agent turns while giving humans a clean store/reader page:

- **\`README.md\`** (and optional localized **\`README.<locale>.md\`** such as **\`README.zh-CN.md\`**): rendered automatically in the active UI language on Discover, Installed, plugin Skill previews, and Skill Studio (Installed, plugin previews, and Skill Studio fall back to \`SKILL.md\` when no matching README exists; Discover shows description/metadata and collection members when absent). Write for humans: what problem it solves, before/after examples, quick usage, and what files are included. Remember that editing a README updates human documentation only—behavioral changes belong in \`SKILL.md\` (and then reconcile the READMEs).
- **\`cover.webp\` / \`cover.png\` / \`cover.jpg\`** (optional, ≤ 5 MB, 3:2 landscape): displayed on Discover, Installed, Skills › Mine, and Studio tiles.
- **\`preview/\`** (optional): human-only visual preview assets.

### Visual Identity & No Custom \`icon\` Field

Unlike plugins (\`omg-plugin.json\` \`icon\`), **Skills intentionally have no \`icon\` field**:
- Without a \`cover.*\`, OhMyGame automatically renders a deterministic colored monogram across Studios, Mine, Installed, project pickers, \`⌘K\`, and \`@\` mentions, and a semantic category icon in Discover.
- Do **not** add an \`icon\` key to \`SKILL.md\`, do **not** create a plugin-style \`icon.svg\`, and do **not** run \`omg project icon\` or \`omg project cover\` in a Skill Studio (those belong to game projects only).

## 3. Linking & Publishing Commands (Only When User Asks)

- **Validate**: \`omg skill check skills\` (MCP: \`skill_check\`)
- **Hot-link globally (zero-token default)**:
  - \`omg skill dev skills --mode on-demand --yes\` (recommended: 0 tokens until enabled in a project or \`@\`-mentioned)
  - \`omg skill dev skills --mode always --yes\` (only if user explicitly wants it active in every project)
  - Unlink back to Draft: \`omg skill remove <name> --yes\`
- **Publish single Skill**:
  - Preview first: \`omg skill publish <name> --folder skills\`
  - With cover/categories: \`omg skill publish <name> --folder skills --cover skills/<name>/cover.webp --categories feel,testing\`
- **Publish collection (2+ Skills)**:
  - Preview first: \`omg skill publish <skill-a> <skill-b> --folder skills --repository <repo> --title "<Title>" --description "<Summary>"\`
- Always show the preview and confirm before passing \`--yes\` (publishing creates/updates a public GitHub repository and release).
`;

const SANDBOX_LAB_MD = `# Testing & Iterating in the Sandbox Lab

The Studio's **Lab** panel runs clean-room agent sessions inside \`sandbox/\` (\`sandbox/ohmygame.json: { "sandbox": true }\`):
- **Candidate runs** (\`Natural\` / \`Direct\`) stage **only** \`ohmygame\` + this Studio's \`skills/*\` (excluding \`ohmygame-skill\` and unrelated global Skills).
- **Baseline runs** stage **only** \`ohmygame\` (no Studio Skills) for honest A/B comparison.
- **Authoring chat** (on the left) excludes this Studio's own dev-linked Skills so you edit them instead of executing them.

## 1. Designing an Effective Test Suite (\`skill-lab.json\`)

Aim for 4–6 small, high-signal regression prompts:
1. **Natural positive (2–3 cases)**: realistic user requests phrased *without* naming the Skill—tests whether \`description\` triggers reliably.
2. **Natural negative / near-miss (1–2 cases)**: adjacent game-dev requests that should **not** load this Skill—guards against over-triggering.
3. **Direct execution (1–2 cases)**: \`@<name> <task>\` testing whether the body instructions produce noticeably better output than **Baseline**.

Every case in \`skill-lab.json\` (version 1) has \`{ "id", "prompt", "mode": "natural" | "direct", "skill"?, "note"? }\` where \`note\` captures the expected behavior / pass criteria.

> **Tool scope**: \`skill_lab\` manages saved cases (\`list\` / \`save\`) and resets \`sandbox/\` (\`reset\`). It does **not** run LLM evaluations itself—actual runs happen interactively in the Lab panel.

## 2. Interpreting Trigger Detection & Iterating

The Lab's trigger badge is heuristic (it checks whether tool steps read \`<name>/SKILL.md\`, called a \`skill\` tool for \`<name>\`, or ran \`skill show <name>\`). Always inspect the actual output, not just the badge:

- **Missed natural trigger**: the \`description\` lacked the user's real vocabulary or task framing—refine \`description\` without exceeding 300 characters.
- **False-positive trigger**: add a crisp negative clause (\`Skip ...\`) to \`description\`.
- **Triggered, but output equals Baseline**: the body is too generic—replace abstract advice with concrete defaults, exact checks, or a worked example.
- **Triggered, but agent broke something**: add an explicit guardrail or verification step in \`SKILL.md\`.
- Reset \`sandbox/\` between experiments whenever leftover files could skew a later test.
`;

/** All files in `.agents/skills/ohmygame-skill/`, keyed by path relative to that Skill folder. */
export function skillAuthoringFiles(): Record<string, string> {
  return {
    "SKILL.md": SKILL_MD,
    "references/authoring-guide.md": AUTHORING_GUIDE_MD,
    "references/metadata-and-packaging.md": METADATA_AND_PACKAGING_MD,
    "references/sandbox-lab.md": SANDBOX_LAB_MD,
  };
}

/** Writes or refreshes `.agents/skills/ohmygame-skill/` in place inside a Skill Studio. */
export async function syncSkillAuthoringSkill(projectRoot: string, options: { create?: boolean } = {}): Promise<void> {
  const skillRoot = path.join(projectRoot, SKILL_AUTHORING_DIR);
  if (!options.create && !existsSync(path.join(skillRoot, "SKILL.md"))) return;
  for (const [relative, latest] of Object.entries(skillAuthoringFiles())) {
    const dest = path.join(skillRoot, relative);
    const current = await readFile(dest, "utf8").catch(() => "");
    if (current !== latest) {
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, latest).catch(() => {});
    }
  }
}
