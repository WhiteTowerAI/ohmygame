# Skills

A Skill is a standard [Agent Skills](https://agentskills.io) folder: a `SKILL.md` file starting with `name` and `description` frontmatter, alongside any supporting files it references. OhMyGame delivers active Skills to every agent in a chat (Claude Code, Codex, Pi, and ACP agents). For background and trade-offs from the legacy app, see [the earlier Skills research](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/skills.zh-CN.md).

## Where Skills live

| Scope | Folder | Notes |
| --- | --- | --- |
| Built-in | `skills/ohmygame` in the install | OhMyGame's own Skill (how to use `omg`), included in every chat |
| Plugin | Folder named by a plugin manifest's `skills` | Active in projects where the plugin is starred or open as a panel; see [plugin Skills](plugins.md#skills) |
| Global (all projects) | `skills/<name>/` under `<home>` | Included in chats across every project |
| Project | `<project>/.agents/skills/<name>/` | Checked into Git and included in project exports |

- When names collide, a project's own Skill overrides a global Skill, and a global Skill overrides a plugin's Skill.
- A project can disable a shared (global, active plugin, or built-in) Skill—or enable an unstarred plugin's Skill—in `ohmygame.json`: `{ "skills": { "hit-feel": false, "tiled-maps": true } }`.
- Skills placed in `<project>/.claude/skills` are read natively by Claude Code only; OhMyGame lists them for visibility without forwarding them to other agents.

## Keeping descriptions short

Agents carry every active Skill's `name` and `description` on every turn, while reading the full `SKILL.md` body only when needed (see [decisions](decisions.md), "Skill descriptions cost tokens on every step"). Keep `description` to one or two sentences under 300 characters, put detailed procedures in the `SKILL.md` body and companion files, and install game-specific Skills into that project rather than globally.

## Optional UI localization and categories

`name` (slug) and `description` stay canonical for agents. To show localized titles and summaries in the UI or tag categories for Discover—while staying compliant with the [Agent Skills](https://agentskills.io) flat `metadata` map—add optional string keys under `metadata:` in `SKILL.md`:

```yaml
metadata:
  ohmygame-title: Hit Feel
  ohmygame-title-zh-CN: 打击感
  ohmygame-description-zh-CN: 通过震屏、顿帧与闪白强化命中反馈。
  ohmygame-categories: feel art-style
```

The marketplace index (`skill_market`) also accepts optional `displayName` and `summary` locale maps on Skills and collections, falling back to canonical `name`/`title` and `description` when absent. Search in Discover and Installed matches localized text, category names, and raw slugs alike.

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
- `omg skill update [name] [--project]`: checks for and applies updates to marketplace-installed Skills, warning in the preview if local files were modified since installation.
- `omg skill enable <name> --enabled/--no-enabled [--global]`: enables or disables a shared Skill (global, plugin, or built-in) in the current project's `ohmygame.json`, or with `--global`, toggles a global Skill across all projects in `<home>/skills.json`.
- `omg skill open <name> [--scope …] [--plugin …]`: opens the Skill's folder in the system file manager (local machine only).
- `omg skill market [--refresh]`: lists Skills and collections from the marketplace and marks installed ones, falling back to the cached index with a notice when offline.
- `omg skill show <name> [--scope …] [--plugin …] [--file <path>]`: reads the active Skill's `SKILL.md` (or another text or image file inside it) along with its file listing.
- `omg skill move <name> --to global|project [--replace]`: moves a Skill between the current project and all projects, preserving its recorded install source.
- `omg skill publish <name>… [--project] [--cover <image>] [--categories a,b] [--repository <repo> --title <title> [--description …]]`: publishes to the marketplace; see [Publishing](#publishing) below.
- `omg github login [--background]`, `omg github status`, `omg github logout`: manages the GitHub account used for publishing.

## Saving from a chat

The first item in the chat composer's `/` menu is **Save as Skill** (provided by OhMyGame regardless of whether the agent supports native slash commands). Selecting it adds a **Save as Skill** chip above the composer where you can describe what to capture—or send it blank, which defaults to `"Save this as a Skill."` OhMyGame appends instructions telling the agent to write `<project>/.agents/skills/<name>/SKILL.md` with `name` and `description` frontmatter, omit secrets and machine-specific absolute paths, and update an existing related Skill rather than duplicating it.

When the turn finishes, the engine compares `<project>/.agents/skills/*/SKILL.md` before and after the turn. Any created or updated Skill adds a notice row in the chat ("Saved Skill X" or "Updated Skill X") with **View** (opens it in the Skills page) and **Use in all projects** (`omg skill move X --to global`, also available from a project Skill's menu on the Skills page).

## Skills page

**Skills** sits in the sidebar ahead of **Plugins**, with two tabs (**Discover** opens first when marketplace entries exist):

- **Discover**: category-filtered cover cards—with collections shown as a single card ("N Skills") and animated previews on hover. Clicking a card opens a detail sheet showing its description, **Install** / **Install collection** (choosing all projects or one project), metadata (publisher, size, whether scripts are included, parent collection), and any linked Skills installed alongside it. Name collisions prompt before replacing. When the marketplace is unreachable, the page explains why and notes that Skills can still be added from GitHub or this computer; when disabled, it says so. Cover images load strictly from the marketplace host.
- **Add** (local machine only): accepts a GitHub URL or a local folder/ZIP path, lets you choose all projects or a single project, and previews discovered Skills before installing.
- **Installed**: groups global Skills on the left under **All projects** (folding installed market collections into pack rows with covers and global on/off switches), with per-project Skills and plugin/OhMyGame Skills folded below; the right pane renders the selected Skill pack or Skill's `SKILL.md` and file tree, with global toggles and delete actions on the local machine. Plugin Skills follow their plugin's lifecycle and are read-only here, with **Open plugin** jumping to the Plugins page.

Symlinks inside Skills are rejected, and a single source archive/folder may not exceed 50 MB or 5,000 files. Install provenance is tracked in `<home>/skills.json` (never overwritten if unreadable).

## Marketplace

OhMyGame reads the Skills marketplace (`skills.ohmygame.ai`, configured via `skills.url`, or `off` to disable):

- The pointer file resolves a content-addressed index verified by SHA-256;
- Every Skill Release is signature-verified against the marketplace public key, tarballs must come from the index's own host without redirects, and downloads verify both byte size and SHA-256;
- The verified index is cached in `<home>/skills-market.json` for 30 minutes and reused with a notice when offline.

## Publishing

Matching the legacy app's **Publish to Discover**: Skills you authored (created locally or installed from a local folder or ZIP—not installed from the marketplace or GitHub) publish to a public repository under your own GitHub account and appear in Discover within 30 minutes.

- **Sign-in**: `omg github login` uses GitHub's device flow (sharing the legacy Plugin Publisher OAuth App and requesting only `public_repo`): enter the displayed code on GitHub. The token and login are stored in the engine's secret store (system keychain or owner-only file) and never appear in output. If GitHub rejects the token later, the engine signs out automatically.
- **Single Skill**: publishes to `<login>/<name>` with files at the repository root and marketplace id `<lowercase-login>/<name>`, optionally attaching a root cover image (`--cover`, PNG/JPEG/WebP up to 5 MB).
- **Collection (multiple Skills)**: publishes to a user-named repository (`--repository`), placing each Skill under `skills/<name>/`, generating a root `README.md` (title, summary, and one line per Skill), and optionally attaching a root cover image (`--cover`).
- **Categories (`--categories`)**: optionally sets `metadata.ohmygame-categories` in the published `SKILL.md` copy without mutating local files on disk (in the web UI, selectable from the marketplace's category list, up to 3).
- Adds the `ohmygame-skill` repository topic and creates a Release tagged by content hash: re-publishing unchanged content is a no-op; removed Skill files are deleted from the repository while unrelated files added by the author (such as `LICENSE` or GitHub workflows) are left intact.
- Validates marketplace rules before pushing: `SKILL.md`'s `name` must match its folder name, `description` is required (up to 1,024 characters), each Skill is at most 20 MB and 5,000 files, and any relative links pointing into a sibling Skill require publishing that sibling in the same collection. An existing repository with the same name that does not belong to this Skill is left untouched.
- Publishing is a `public` action: without `--yes` it previews what will be published and where; when invoked by an agent inside a chat, the chat prompts for confirmation first.
- **Web UI**: own Skills under **Skills › Installed** include **Publish to Discover** in their menu—prompting for GitHub device sign-in first if needed ("Copy code and open GitHub"), then allowing sibling Skills from the same scope to be checked and published together as a collection.

Automated tests run strictly against the fake GitHub server (`OMG_GITHUB_API`, `OMG_GITHUB_LOGIN`), never against real GitHub.
