# Skills

A Skill teaches an agent how to do one kind of work: draw in a pixel style,
add hit feel, package a WeChat mini game. Besides the Skills that come with
plugins, the person installs Skills of their own, for every project or for one
project. They are lighter than plugins: a Skill runs nothing in the app, asks
for no permissions and has no settings. Installing one copies a folder. The
plan, with what comes next (the Skills page, a market, moving the plugins that
only carry Skills), is [skills-plan.zh-CN.md](skills-plan.zh-CN.md), tracked in
[#1276](https://github.com/WhiteTowerAI/ohmygame/issues/1276).

## A Skill's folder

A Skill is an [Agent Skills](https://agentskills.io) folder, so the same folder
works in Claude Code, Codex and OpenCode. OhMyGame reads a few more files,
all optional:

```
pixel-16/
  SKILL.md        for the agent: `name` and `description` in its frontmatter
  README.md       for people: the Skill's page shows it
  cover.*         its cover image; without one, the README's first image
  preview/        media the README shows (a suggestion, not required)
  references/ scripts/ assets/
```

- The folder's name is the Skill's name: lower-case words joined by single
  hyphens, at most 64 characters. Installing renames a Skill whose
  frontmatter name isn't one, and rewrites its frontmatter to match.
- The cover and the README's images must be inside the folder. A cover is
  `cover.png`, `.jpg`, `.gif`, `.webp`, `.avif` or `.svg`.
- `cover.*` and `preview/` are for people. They aren't copied when a coding
  agent's Skills are staged for its session, so a `SKILL.md` shouldn't refer
  to them. The README is copied, as a `SKILL.md` may point to it.

## Where Skills are installed

| Scope | Folder | Who reads it |
| --- | --- | --- |
| Every project | `<data>/skill-library/skills/<name>/` | Every project's agents, through OhMyGame, as plugins' Skills are |
| One project | `<project>/.agents/skills/<name>/` | Pi, Codex and OpenCode by themselves; OhMyGame stages them for Claude Code and agents provided by plugins |

A project's installed Skills travel with it in Git and in project archives. Archives
exclude temporary copies made while installing or moving a Skill. Publishing a
game leaves them out, as it leaves out every folder whose name starts with a
dot.

A project turns off a Skill installed for every project in its
`ohmygame.json`:

```json
{ "type": "general", "skills": { "hit-feel": false } }
```

Turning it back on removes the entry. A project's own Skill wins over one for
every project with the same name: the latter isn't loaded there. An older
OhMyGame ignores `skills`.

`<data>/skill-library/sources.json` (`version: 1`) remembers where each Skill
came from, for its page and later updates: its source, the collection it came
with and when. Project Skills are listed by the project's real folder. A file
from a newer OhMyGame is left as it is, and installing waits until it can be
read.

## Installing

A source holds one Skill or many. Every `SKILL.md` it reaches becomes a Skill,
the way [packaging a repository of Skills](plugins.md#packaging-a-repository-of-skills)
finds them (`copySkills` in `src/daemon/plugin-conversion.ts`): a Skill nested
in another's folder gets its own, and a file a `SKILL.md` links to outside its
folder is copied into its `_shared/` folder. Hidden files and `node_modules`
are left out, and a link anywhere refuses the source.

- **GitHub:** a public repository's address, or a folder in it:
  `https://github.com/acme/skills/tree/main/skills/pixel-16`. A `/blob/…/SKILL.md`
  link means its folder. The branch or tag after `/tree/` may contain
  slashes; the shortest one that exists wins, as on GitHub. The commit is
  downloaded from `codeload.github.com`, with the plugin sources' network.
- **A folder** on this computer, by its full path.
- **A ZIP,** as the request's body. A ZIP that wraps everything in one folder
  is unwrapped, and macOS's `__MACOSX` folder is left out.

Downloads and ZIPs are at most 50 MB and 5,000 files. Installing refuses when a
Skill of the same name is already there, unless the request says `replace`;
nothing is installed then. `names` installs only some of a source's Skills,
with the Skills they link to (`../other/…`). Moving a Skill to the other scope
doesn't move the Skills it links to, so those links break until they move too.

## The Skills page

**Skills**, in the sidebar before Plugins (`#/skills`), lists the Skills for
every project, then each project's own under the project's name, then the
plugins that are on and bring Skills, one row each, which open the plugin's
page. A row's menu moves a Skill to one project or to every project, shows its
folder (desktop app) and removes it.

**Add** reads a GitHub address, a folder or a ZIP first (`/skills/inspect`),
lists the Skills it holds to choose from, says which would replace one already
there, and installs the chosen ones for every project or for a project.

A Skill's page (`#/skills/<scope>/<name>`, with `?project=<id>` for a
project's own) shows:

- **Pictures:** the cover, then the images and video its README shows, then
  the rest of `preview/`, to pick from below the large one.
- **About:** its README, or its `SKILL.md` without the frontmatter. Markdown's
  image syntax shows an image, a video (`.mp4`, `.webm`, `.mov`), a sound
  (`.mp3`, `.wav`, `.ogg`, `.m4a`) or a 3D model (`.glb`), from the Skill's
  folder only: a web address is shown as its text, never loaded.
- **Files:** its files beside the chosen one: Markdown rendered, text as it
  is, media played.
- Beside them, its name and description; **Try it**, which starts a
  conversation with `$<name>` in the message box, in its project or in one the
  person picks; and where it is used, how to call it, its source, when it was
  installed, its size and whether it has scripts.

## Routes

`project` is a project's id.

| Route | Does |
| --- | --- |
| `GET /skills?project=` | The Skills for every project and, with a project, its own. With a project, each Skill for every project says whether it is `on` there. With `projects=all` instead, `projects` lists every project that has Skills of its own. |
| `POST /skills` | Installs from `{ source: { type: "github", url } \| { type: "directory", path }, scope, project?, names?, replace? }` |
| `POST /skills/inspect` | What `{ source, scope, project? }` holds, without installing it: `{ skills, taken, notes }`, where `taken` are the ones already installed there |
| `POST /skills/archive?scope=&project=&name=&names=&replace=` | Installs from a ZIP (`application/zip`) |
| `POST /skills/archive/inspect?scope=&project=&name=` | What a ZIP holds, as `/skills/inspect` |
| `DELETE /skills/:scope/:name?project=` | Removes a Skill |
| `POST /skills/:scope/:name/move` | Moves a Skill to the other scope: `{ project }` is the project it goes to or comes from |
| `PUT /projects/:id/skills/:name` | `{ on }` for a Skill for every project, in that project |
| `GET /skills/:scope/:name/folder?project=` | The Skill's folder, for the desktop app to show it |
| `GET /skills/:scope/:name/files?project=` | A Skill's files, without hidden ones |
| `GET /skills/:scope/:name/file?project=&path=` | One of them. Text files come as `text/plain`, media with its type, everything with `nosniff` and a sandboxing CSP. |

A change restarts the sessions that load the Skill: every project's for a Skill
for every project, the project's for its own.

## Code

`src/daemon/skill-library.ts` (the library), `src/daemon/skill-routes.ts`,
`src/shared/skills.ts` (the shapes), and in `src/daemon/app.ts`,
`projectPluginSkills`, which gives agent sessions plugins' Skills and these.
The page: `src/renderer/skills.tsx`, `skill-detail.tsx`, `skill-add-dialog.tsx`
and `skill-media.tsx`. Tests: `test/skill-library.test.ts`,
`test/skills-page.test.tsx`.
