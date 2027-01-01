# Skills

A Skill is a standard [Agent Skills](https://agentskills.io) folder: a `SKILL.md` file starting with `name` and `description` frontmatter, alongside any supporting files it references. OhMyGame delivers active Skills to every agent in a chat (Claude Code, Codex, Pi, and ACP agents). For background and trade-offs from the legacy app, see [the earlier Skills research](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/skills.zh-CN.md).

## Where Skills live

| Scope | Folder | Notes |
| --- | --- | --- |
| Built-in | `skills/ohmygame` in the install | OhMyGame's own Skill (how to use `omg`), included in every chat |
| Plugin | Folder named by a plugin manifest's `skills` | Active in projects where the plugin is starred or open as a panel; see [plugin Skills](plugins.md#skills) |
| Global (all projects) | `skills/<name>/` under `<home>` | Available across every project (`always` active by default, or `on-demand` with 0 tokens until enabled in a project or `@`-mentioned); may also be a hot-reloading dev link from a Skill Studio |
| Project | `<project>/.agents/skills/<name>/` | Checked into Git and included in project exports |
| Skill Studio | `<home>/skill-projects/<slug>/skills/<name>/` | Standalone AI authoring & clean-room sandbox workbench (`ohmygame.json: { "skill": "skills" }`), managed under **Skills › Mine** |

- When names collide, a project's own Skill overrides a global Skill, and a global Skill overrides a plugin's Skill.
- A global Skill can be set to `on-demand` (`omg skill mode <name> on-demand`): it costs 0 tokens by default across projects until explicitly enabled in a project's `ohmygame.json` (`{ "skills": { "<name>": true } }`) or invoked via `@<name>` in chat.
- A project can disable a shared (global, active plugin, or built-in) Skill—or enable an `on-demand` global or unstarred plugin Skill—in `ohmygame.json`: `{ "skills": { "hit-feel": false, "tiled-maps": true } }`.
- Skills placed in `<project>/.claude/skills` are read natively by Claude Code only; OhMyGame lists them for visibility without forwarding them to other agents, and offers one-click adoption to `<project>/.agents/skills` (`omg skill move <name> --to agents`) or into a standalone Skill Studio (`omg skill studio <name> --action copy`).

## Keeping descriptions short

Agents carry every active Skill's `name` and `description` on every turn, while reading the full `SKILL.md` body only when needed (see [decisions](decisions.md), "Skill descriptions cost tokens on every step"). Keep `description` to one or two sentences under 300 characters, put detailed procedures in the `SKILL.md` body and companion files, and install game-specific Skills into that project rather than globally.

For human-facing overview documentation, a Skill (or collection repository) may include a top-level `README.md` (or localized `README.<locale>.md`). `stageSkills()` strips top-level `README*.md` alongside `cover.*` and `preview/` so agent workspaces stay clean, while `omg skill show [--locale <tag>]` returns optional `readme` and `readmeFile` fields (and `omg skill market` resolves same-origin `readme` / `readmes` URLs read through `omg skill readme <id> [--kind skill|collection] [--locale <tag>]`) so the UI renders the human guide first without needing R2 CORS and falls back to `SKILL.md` when absent.

## Optional UI localization and categories

`name` (slug) and `description` stay canonical for agents. To show localized titles and summaries in the UI or tag categories for Discover—while staying compliant with the [Agent Skills](https://agentskills.io) flat `metadata` map—add optional string keys under `metadata:` in `SKILL.md`:

```yaml
metadata:
  version: "1.2.0"
  ohmygame-title: Hit Feel
  ohmygame-title-zh-CN: 打击感
  ohmygame-description-zh-CN: 通过震屏、顿帧与闪白强化命中反馈。
  ohmygame-categories: feel art-style
```

`metadata.version` (per the [Agent Skills](https://agentskills.io) spec) is optional and display-only—never required to publish, never auto-bumped, and separate from marketplace update detection (which compares per-Skill content hashes). The marketplace index (`skill_market`) also accepts optional `displayName` and `summary` locale maps on Skills and collections, plus optional `displayVersion`, `updatedAt`, and `releaseTag` metadata, falling back cleanly when absent. Search in Discover and Installed matches localized text, category names, and raw slugs alike.

## How agents receive Skills

OhMyGame stages active Skills when starting an agent process for a chat and removes the staged copy when the process closes:

- **Claude Code**: packaged as a per-chat plugin named `ohmygame`, appearing in the `/` menu as `/ohmygame:<name>`.
- **Codex**: copied into a staged directory and registered via `skills/extraRoots/set`; Codex reads `<project>/.agents/skills` natively.
- **Pi**: passed via `--skill <folder>` for each Skill.
- **ACP agents** (Antigravity, OpenCode, etc.): copied into a staged directory, passed via session `additionalDirectories` when supported, and summarized in the opening turn context.

## Commands

- `omg skill list`: lists Skills visible to agents here, including any disabled or shadowed by the project.
- `omg skill add <source> [--project] [--names a,b] [--replace]`: previews what will be installed and where; requires `--yes` to install. `<source>` can be:
  - A local folder or `.zip`, where every folder containing `SKILL.md` counts as a Skill;
  - A marketplace id `publisher/name` (installed together with any sibling Skills it links to);
  - GitHub: `owner/repo[@tag]` (when no marketplace entry matches that id), `github:owner/repo` (latest Release tarball, falling back to the repository's default branch), or `https://github.com/owner/repo/tree/<branch>/<folder>`.
- `omg skill remove <name> [--project]`.
- `omg skill update [name] [--project] [--review-id <id>]`: checks for and applies updates to marketplace-installed Skills (and any newly linked dependencies), preserving global `on-demand` activation mode, binding preview approval via `reviewId`, and warning in the preview if local files were modified since installation.
- `omg skill enable <name> --enabled/--no-enabled [--global]`: enables or disables a shared Skill (global, plugin, or built-in) in the current project's `ohmygame.json`, or with `--global`, toggles a global Skill across all projects in `<home>/skills.json`.
- `omg skill mode <name> always|on-demand`: sets whether a global Skill is always active in every project (`always`) or costs 0 tokens by default (`on-demand`, loading only when enabled per project or `@`-mentioned in chat).
- `omg skill new <folder> [--name <name>] [--description <text>]`: scaffolds a starter Skill folder with `SKILL.md`.
- `omg skill check <folder>`: validates a Skill folder or collection (`SKILL.md` frontmatter, reserved name, name/folder match, YAML quoting hazards, description/body token budgets, optional `metadata.ohmygame-*` and `cover.*` rules, relative/sibling file links and stripped-showcase references, size/file limits, symlink checks, and secret/local-path scans across docs and scripts).
- `omg skill dev <folder> [--replace] [--mode always|on-demand]`: symlinks a local Skill folder (or collection) into `<home>/skills/` with live file watching so edits take effect immediately without copying. `omg skill remove <name>` unlinks it without deleting your source files.
- `omg skill fork <name> [folder] [--scope …] [--plugin …] [--new-name <name>]`: copies an installed, project, plugin, or built-in Skill into a local folder for customization.
- `omg skill studio <name> [--scope …] [--plugin …] [--action move|copy] [--new-name <name>]`: opens, migrates (`move`), or forks (`copy`) an existing Skill into a standalone Skill Studio under `<home>/skill-projects/`.
- `omg skill lab [--action list|save|reset]`: manages saved regression test cases (`skill-lab.json`) and resets the clean-room `sandbox/` inside a Skill Studio.
- `omg project skill`: inspects a Skill Studio's Skills, validation issues, token budgets, dev-link state, and saved lab test cases.
- `omg skill open <name> [--scope …] [--plugin …]`: opens the Skill's folder in the system file manager (local machine only).
- `omg skill market [--refresh]`: lists Skills and collections from the marketplace and marks installed ones, falling back to the cached index with a notice when offline.
- `omg skill readme <id> [--kind skill|collection] [--locale <tag>]`: reads a marketplace Skill or collection's README through the engine (using its proxy, same-origin check, and cache).
- `omg skill show <name> [--scope …] [--plugin …] [--file <path>] [--locale <tag>]`: reads the active Skill's `SKILL.md` (or another text or image file inside it) along with its file listing and localized `README*.md` when present.
- `omg skill move <name> --to global|project|agents [--replace]`: moves a Skill between the current project and all projects (preserving its recorded install source), or with `--to agents`, copies a Claude-only `.claude/skills` Skill into `.agents/skills` for every agent.
- `omg skill publish <name>… [--project] [--folder <dir>] [--cover <image>] [--categories a,b] [--repository <repo> --title <title> [--description …]]`: publishes to the marketplace; see [Publishing](#publishing) below.
- `omg github login [--background]`, `omg github status`, `omg github logout`: manages the GitHub account used for publishing.

## Saving from a chat

The first item in the chat composer's `/` menu is **Save as Skill** (provided by OhMyGame regardless of whether the agent supports native slash commands). Selecting it adds a **Save as Skill** chip above the composer where you can describe what to capture—or send it blank, which defaults to `"Save this as a Skill."` OhMyGame appends instructions telling the agent to write `<project>/.agents/skills/<name>/SKILL.md` with `name` and `description` frontmatter, omit secrets and machine-specific absolute paths, and update an existing related Skill rather than duplicating it.

When the turn finishes, the engine compares `<project>/.agents/skills/*/SKILL.md` before and after the turn. Any created or updated Skill adds a notice row in the chat ("Saved Skill X" or "Updated Skill X") with **Polish in Studio** (`omg skill studio X --action move`), **View** (opens it in the Skills page), and **Use in all projects** (`omg skill move X --to global`, also available from a project Skill's menu on the Skills page).

## Skills page

**Skills** sits in the sidebar ahead of **Plugins**, with three tabs (**Discover** opens first when marketplace entries exist; `?tab=mine` opens **Mine**):

- **Discover**: 2-column borderless store list placing collections and standalone Skills at the same visual tier (`84×56` 3:2 cover/motion preview on hover, or a semantic category icon when no cover is set, paired with monochrome **Install** / **Open** pills), organized into four game-dev discipline groups (**Design**, **Art & Assets**, **Engineering**, **QA & Launch**) with secondary sub-category pills and grouped sections underneath. Clicking a row opens a README-first detail modal with a sticky breadcrumb topbar, prev/next stepping, and a borderless `264px` right rail holding the 3:2 media stage (never duplicated in the header) and metadata (publisher, count/size, scripts, source link). Collections with a same-origin README show **About** and **Skills in it** underline tabs; name collisions prompt before replacing. When the marketplace is unreachable, the page explains why and notes that Skills can still be added from GitHub or this computer; when disabled, it says so. Covers, motion previews, and READMEs load strictly from the marketplace host.
- **Add** (local machine only): creates a new Skill Studio (**Make with AI**), or adds Skills from a GitHub URL or a local folder/ZIP path, letting you choose all projects or a single project and previewing discovered Skills before installing.
- **Installed**: modern 2-pane split pairing a `336px` left directory (with a lightweight inline **Update all** strip at the top only when updates exist, global Skills and installed packs under **All projects**, and per-project and plugin/OhMyGame Skills folded below) with a full-width single-column reader pane on the right. The reader shows the best matching localized `README.<locale>.md` or `README.md` first (falling back to marketplace READMEs when installed from Discover, then `SKILL.md`), puts the **Activation** (`Always active` | `On-demand`) control inline on the right of the underline **About** / **Files** tabs bar, gives **Files** the full reader width, and tucks metadata and Studio/folder actions into a quiet footer. Plugin Skills follow their plugin's lifecycle and are read-only here, with **Open plugin** jumping to the Plugins page.
- **Mine**: splits authoring workspaces cleanly into two quiet sections—**Studios** (with **Make with AI**, live inline chat activity when a Studio is waiting/working/finished, accurate draft/activation/partial-link status, and **Open** entering `/p/<studio>`) and **Linked folders** (external `omg skill dev` links, only shown when present, showing activation status and shortened folder path with read-only **View** and an overflow menu for **Show in folder**, confirmed **Copy to Studio** / **Move to Studio**, and **Unlink**). The main sidebar **Skills** entry and **Mine** tab pill surface a single quiet dot when any Skill Studio is waiting, working, or has unread finished output (`waiting > working > unread`).

Symlinks inside Skills are rejected, and a single source archive/folder may not exceed 50 MB or 5,000 files. Install provenance is tracked in `<home>/skills.json` (never overwritten if unreadable).

## Skill Studio & Sandbox Lab

`omg new --kind skill` (or **Skills › Mine › Make with AI**) creates a standalone Skill Studio workspace under `<home>/skill-projects/` with `"skill": "skills"` in `ohmygame.json`, `AGENTS.md`, the built-in `ohmygame-skill` authoring guide (`SKILL.md` plus on-demand `references/authoring-guide.md`, `references/metadata-and-packaging.md`, and `references/sandbox-lab.md` in `.agents/skills/`, refreshed automatically by `omg project skill`), starter `skills/<name>/SKILL.md`, and an isolated `sandbox/` folder marked `{ "sandbox": true }`:

- **Visual identity without a custom icon schema**: Skills intentionally do not define a separate `icon` field (unlike plugins' `omg-plugin.json`). Across the Studio rail, **Skills › Mine**, the Skill panel header, **Skills › Installed**, Project Settings › Skills, `⌘K`, and `@` mentions, OhMyGame displays a plugin's icon (for plugin-bundled Skills), a Skill's local `cover.webp`/`cover.png`/`cover.jpg` (served via `GET /v1/skill-cover` or `/v1/files`, falling back to marketplace covers when installed from Discover), or a deterministic colored monogram keyed by canonical slug—keeping the monochrome Skill mark reserved for the concept of Skills and semantic category icons (`metadata.ohmygame-categories`) reserved for Discover store thumbnails, category filters, and Home previews. `omg project icon` and `omg project cover` apply to game/asset projects only and refuse writes inside Plugin and Skill Studios.
- **Locale-first README preview & document switcher**: the Skill panel previews the best available non-empty localized `README.<locale>.md` or `README.md` for the active UI language by default (falling back to `SKILL.md` when none exist or while a README is still empty). Whenever top-level `README*.md` files exist alongside `SKILL.md`, a compact semantic document selector (**Guide · …** / **Agent instructions**, with filenames as secondary labels) is shared by **Preview** and **Edit** so authors can inspect and edit both human docs and `SKILL.md` without switching app language—pinning the active document once the author selects, edits, scrolls, or opens it from **Files**, reconciling per-file unsaved drafts and 3-way merge conflicts cleanly while keeping token budgets and validation scoped to `SKILL.md`.
- **Draft-first lifecycle**: newly created Skill Studios start as unlinked drafts (`Draft`) so unfinished experiments never pollute real game projects. The right-side **Activation** switch (`Draft` | `On demand` | `Always`) lets you hot-link into `<home>/skills/` in zero-token `on-demand` mode (`omg skill dev skills --mode on-demand --yes`), promote to `Always`, or unlink back to `Draft` in one click; **Install to project…** in `⋯` vendors a portable copy into a game project's `.agents/skills/`.
- **Clean-room Sandbox Lab**: the **Lab** tab runs isolated agent sessions in `<studio>/sandbox` staging strictly `ohmygame` + the Studio's candidate Skill(s) (`ohmygame/skill-lab`) or `ohmygame` alone (`ohmygame/skill-lab-baseline`) for A/B comparison—while the authoring chat on the left excludes the Studio's own candidate Skills so it edits them instead of executing them. Each turn detects whether the candidate Skill was triggered, supports saving reusable regression prompts in `skill-lab.json`, and sends localized structured feedback (including expected-behavior notes and candidate vs. baseline excerpts when available) back to the authoring chat.
- **Zero-pollution previews**: `omg preview` and `omg play` inside a Skill Studio serve `sandbox/index.html` when present, while `sandbox/` stays hidden from `omg project list`.

## Marketplace

OhMyGame reads the Skills marketplace (`skills.ohmygame.ai`, configured via `skills.url`, or `off` to disable):

- The pointer file resolves a content-addressed index verified by SHA-256;
- Every Skill Release is signature-verified against the marketplace public key, tarballs must come from the index's own host without redirects, and downloads verify both byte size and SHA-256;
- The verified index is cached in `<home>/skills-market.json` for 5 minutes (with ETag/SHA-256 revalidation) and reused with a notice when offline.

## Publishing

Matching the legacy app's **Publish to Discover**: Skills you authored (created locally or installed from a local folder or ZIP—not installed from the marketplace or GitHub) publish to a public repository under your own GitHub account and appear in Discover within 30 minutes.

- **Sign-in**: `omg github login` uses GitHub's device flow (sharing the legacy Plugin Publisher OAuth App and requesting only `public_repo`): enter the displayed code on GitHub. The token and login are stored in the engine's secret store (system keychain or owner-only file) and never appear in output. If GitHub rejects the token later, the engine signs out automatically.
- **Single Skill**: publishes to `<login>/<name>` with files at the repository root and marketplace id `<lowercase-login>/<name>`, optionally attaching a root cover image (`--cover`, PNG/JPEG/WebP up to 5 MB).
- **Collection (multiple Skills)**: publishes to a user-named repository (`--repository`), placing each Skill under `skills/<name>/`, generating a root `README.md` (title, summary, and one line per Skill), and optionally attaching a root cover image (`--cover`).
- **Categories (`--categories`)**: sets `metadata.ohmygame-categories` in the published `SKILL.md` copy without mutating local files on disk (1–3 standard Discover category slugs from `genres`, `levels`, `story`, `art-style`, `assets`, `engines`, `feel`, `testing`, `publishing`; the web UI requires at least 1 valid Discover category across the published Skill or collection so published Skills do not fall into "More").
- Adds the `ohmygame-skill` repository topic and creates a human-readable UTC date-based Release (`YYYY.MM.DD`, or `YYYY.MM.DD-2` on same-day republish) titled `<Name> · <tag>` (including optional `metadata.version` when declared) with deterministic change notes and a Compare link. Idempotency compares the repository's managed Git tree directly rather than coupling to tags—so re-publishing unchanged content (including legacy hash tags or retained remote covers) is always a no-op, interrupted Release creation resumes without a duplicate commit, and removed Skill files are deleted while unrelated files added by the author (such as `LICENSE` or GitHub workflows) are left intact.
- Validates marketplace rules before pushing: `SKILL.md`'s `name` must match its folder name, `description` is required (up to 1,024 characters), each Skill is at most 20 MB and 5,000 files, and any relative links pointing into a sibling Skill require publishing that sibling in the same collection. An existing repository with the same name that does not belong to this Skill is left untouched.
- Publishing is a `public` action: without `--yes` it previews what will be published and where; when invoked by an agent inside a chat, the chat prompts for confirmation first.
- **Web UI**: own Skills under **Skills › Installed** include **Publish to Discover** in their menu—prompting for GitHub device sign-in first if needed ("Copy code and open GitHub"), then allowing sibling Skills from the same scope to be checked and published together as a collection.

Automated tests run strictly against the fake GitHub server (`OMG_GITHUB_API`, `OMG_GITHUB_LOGIN`), never against real GitHub.
