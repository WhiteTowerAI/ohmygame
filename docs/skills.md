# Skills

A Skill teaches an agent how to do one kind of work: draw in a pixel style,
add hit feel, package a WeChat mini game. Besides the Skills that come with
plugins, the person installs Skills of their own, for every project or for one
project. They are lighter than plugins: a Skill runs nothing in the app, asks
for no permissions and has no settings. Installing one copies a folder.

The guides for people are on the website:
[Skills](https://ohmygame.ai/docs/skills/) and
[Publish a Skill](https://ohmygame.ai/docs/skills/publish/). Community Skills on
Discover, published from people's own repositories under `publisher/name`
ids, follow [skills-community-plan.zh-CN.md](skills-community-plan.zh-CN.md),
tracked in [#1397](https://github.com/WhiteTowerAI/ohmygame/issues/1397).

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

A Skill for every project can name the kinds of project it's for in its
`SKILL.md`, separated by spaces, as a plugin's `appliesTo` does:

```yaml
metadata:
  ohmygame-project-types: web-game
```

It takes `general`, `web-game`, `asset-canvas` and `godot-game`, matched
against what the project is in the app. It isn't loaded in other kinds of
project, and its page lists the kinds under **Project types**. Without it, a
Skill suits every project. A project's own Skills are always loaded there.

`<data>/skill-library/sources.json` (`version: 2`) remembers where each Skill
came from, for its page and later updates: its source, the collection it came
with and when. Project Skills are listed by the project's real folder. A file
from a newer OhMyGame is left as it is, and installing waits until it can be
read. Version 1 knew only OhMyGame's market Skills, by name; reading it gives
each market Skill the id `ohmygame/<name>` and its collection
`ohmygame/<collection>`, and the next change saves version 2 (compat, until
beta.7 and 2027-01-15).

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

**Skills**, in the sidebar before Plugins (`#/skills`), has two tabs:
**Discover** (`#/skills?tab=discover`), the market's Skills, and **Installed**
(`?tab=installed`). Without a tab in the address it opens on Discover when the
market lists Skills, and otherwise on Installed, which is laid out as the
Plugins page's: a list on the left, and the open page beside it, with the
tabs, search and **Add** staying above.

**Installed** lists the Skills for every project, then each project's own under
the project's name. Two or more Skills from one collection (the market's, or a
repository or folder that held several) are one row first, by title, with the
collection's logo, the middle of its market cover, and how many there are.
It is folded until clicked, as a group in the Plugins page's side list, or
while a search finds some of its Skills, and then shows their names, one line
each, its main Skill first and marked; folded, it is marked while one of its
Skills is shown. A Skill from a market collection has its logo on its
page too. Below them, folded until opened or matched by a search, are
the plugins that are on and bring Skills, one line each, which open the
plugin's page: those Skills are managed in Plugins. The Skill in the address is
open beside the list, else the first one. Its page's **⋯** menu moves it to one
project or to every project, shows its folder (desktop app) and removes it.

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
- Above them, its name and description, and **Try it**, which starts a
  conversation with `$<name>` in the message box, in its project or in one the
  person picks.
- Beside them, under **Information**: where it is used, how to call it, its
  source, when it was installed, its size and whether it has scripts.

In a project, **Plugins & Skills** in the project menu opens the project's
panel. Its **Skills** tab lists the project's own Skills, which open their
page; the Skills for every project, each with a switch for this project (off
and greyed out where the project has its own of the same name); and the
plugins on here that bring Skills. Below them it counts the Skills on here,
asks the project's agent to make one (as below) and adds a Skill to the
project.

## Saving as a Skill

An agent writes a Skill into the project's `.agents/skills/<name>/` when a
message asks it to save one. The message carries a `skill-request` context
(`src/shared/skill-request.ts`): the conversation shows its label, and the
agent reads how to write the folder (the name rules, `SKILL.md`'s `name` and
`description`, files in `assets/`, a README for people, a cover, nothing
secret) and to say afterwards that `$<name>` calls it. Three ways ask:

- **Save as Skill** in a project conversation's `/` list keeps what worked in
  the conversation, or makes the Skill the message describes. It can be sent
  without more text.
- **Save style as Skill** in a canvas image's menu keeps the look of the
  selected images: the canvas's selection goes with the message, and the
  agent copies the images into `assets/` as references.
- **Make with AI** in the Skills page's Add menu (and the project panel's
  Skills tab) starts a conversation with the request in a project the person
  picks.

Once the agent is done, the chat's `$` list reads the Skills again, and a
notice names each Skill the project gained or changed, with a link to its page.
The Skill is the project's own; the Skills page can move it to every project.

## The Skills market

The market's index is built by the
[ohmygame-skills](https://github.com/WhiteTowerAI/ohmygame-skills) repository.
Its index job packs each Skill as a ZIP, signs it with the Skills market's own
key (`ohmygame-skills-1`, apart from the plugin market's), and publishes them
to its own mirror: `https://skills.ohmygame.ai/skills/v2/index.json` points to
index v2 by its digest, and the index lists the categories, publishers (with
their GitHub avatars), collections and Skills, with each Skill's cover, moving
preview and release. `OHMYGAME_SKILL_INDEX_URL` replaces
the address; set empty, it turns the market off. The index is read as the
plugin market's is (`MarketSource` in `src/daemon/plugin-market.ts`): it is
saved, shown from the saved copy first and read again every half hour, and a
saved copy shown because the market can't be reached says so.

Skills reach the market two ways: a pull request to ohmygame-skills, listed as
OhMyGame's own (publisher `ohmygame`), or a release of any public repository
with the topic `ohmygame-skill`, listed under its owner's name. A market Skill
or collection is known by its id, `publisher/name`, so two publishers' Skills
may share a name: installing and updating go by id, and the Skill installs as
a folder of its name, or, beside a different Skill of that name, of
`<name>-<publisher>` (numbered if that's taken too), renamed in its `SKILL.md`.
A collection's id is its repository's, and the Skill of the same id is its
main Skill.

A Skill's version is a hash of its files, so it changes only when they do. A
release's signature covers
`ohmygame-skill-release:2\n<id>\n<version>\n<sha256>` and must come from a
key that signs for every publisher; a Skill whose signature doesn't check,
whose id isn't its publisher's and name, or whose archive isn't on the index's
own host, isn't listed. The index itself
isn't signed, so archives are downloaded without following redirects, and an
archive holding a Skill its release doesn't name is refused. Pictures come
only by a name the index lists for a Skill that is listed, checked against the
digest in it. A publisher's avatar is listed as GitHub's id for them, and
served only for a publisher the index lists, from GitHub's avatar host. Each
market address keeps its own saved index.

**Discover** shows the market as one grid of cards, with a filter for each
category that has Skills: a card for each collection, with how many Skills it
holds, then one for each Skill that isn't in a collection, whose moving preview
plays on hover. A card without a cover shows the Skill mark. A card from
another publisher than OhMyGame ends with who published it (avatar and
`@publisher`); OhMyGame's have no byline and nothing marks them official.
Search matches a Skill's id, so a publisher's name finds their Skills. A collection shows
while one of its Skills is in the chosen category. A card opens in a dialog
over the cards (`DiscoverDialog`, as on the Plugins page); ← and → step to the
card before or after it, and Esc or a click outside closes it. In it, what the
card is and **Install** are on the left, and what's in it on the right, each
column scrolling by itself. A collection's dialog shows its cover and lists its
Skills, its main one first; a Skill opens in place there, with the way back.
**Install collection** installs each of its Skills not there yet, or, when
all are, asks to replace them. A Skill's dialog shows the Skills it installs
with and its facts, from its publisher and repository on. **Install** picks
where: every project or one project. Installing brings the Skills it links to
(`links` in the index), and those they link to, except ones of the same id
installed there already; it fails when the market lacks one. Where a
different Skill has one of their names, it asks: **Replace** replaces that
one, and **Keep both** installs beside it as `<name>-<publisher>`. Where the
Skill itself is installed there already, only Replace installs it again. The
paths the Skills link to each other by (`../<name>/` in their Markdown) follow
the folders they have there, renamed or not, through later installs and
updates too. It records `{ type: "market", id, version }` as their source with
a hash of the files as they were installed, and opens the Skill under the
name it got. A Skill is marked as installed on Discover when one of its id is
installed somewhere, and Installed shows its source as the market's id.

**Updates:** when the market's version of an installed Skill changes, the
Installed tab is marked, and the Skill's row and page have **Update**, which asks first
when the Skill's files (their contents, whether they run, and links) were
changed since they were installed. The daemon checks again as it updates, and
refuses changed files (`skill-changed`) unless the request is `confirmed`.
Updating replaces one Skill alone, and only one that came from the market.

**Publishing:** a Skill's menu has **Publish to Discover** for the person's
own Skills: made in the app, or added from a folder or a ZIP, not from the
market or someone's repository (`isOwnSkill`). It signs in with GitHub as the
Plugin Builder does, and offers the person's other own Skills in the same
place to go with it. One Skill goes to the public repository `<login>/<name>`,
its files at the top; several go to a repository the person names, as a
collection, each in `skills/<name>/`, under a README with the collection's
title and paragraph, its Skills listed, and an optional cover (`cover.png`,
`.jpg` or `.webp`). Hidden files and `node_modules` stay behind, as an install
leaves them out. The repository gets the topic `ohmygame-skill` and a release
tagged with a hash of what was published (`-2` and on when those files were
published before others), so publishing again unchanged does nothing. Files
there that aren't the Skills' (a license, `.github/`), and a collection's
cover when no new one is given, stay. A repository of that name that isn't
the Skill (its top `SKILL.md` names another) or the collection (no topic, or a
Skill at the top) is refused, as is a Skill that links into one not published
with it. Discover lists it within half an hour. The local Skills stay as they
are; publishing again after changing them releases a new version.

## Preinstalled Skills

The app brings the Web Game Studio and Game Studio collections, which used to
be plugins, as Skills for every project. `config/preinstalled-skills.json`
(`version: 2`) pins each of their Skills to the market's signed release, by
id; `bun run pin:preinstalled-skills` pins them again to what the market lists
now, or to the collections it's given, such as `ohmygame/game-studio`.
`bun run prepare:preinstalled-plugins` downloads and checks them into
`.runtime/preinstalled-plugins/skills/`, which ships with the app.

When the app starts, it installs the pinned Skills missing for every project,
as installing them from the market would, so the market updates them later.
`<data>/skill-library/preinstalled.json` (`version: 2`, by id) remembers the
version it installed, and it updates only that copy, unchanged, to a newer pin.
Version 1 kept them by name; it's rewritten with `ohmygame/` ids when read
(compat, until beta.7 and 2027-01-15). One the person
removed, or moved into a project, doesn't come back.

Moving over from the plugins (compat, until beta.9 and 2027-03-01): the first
start installs a plugin's Skills unless the person had removed the plugin, or
turned it off for every project and on in none, then removes the plugin. If
it was off for every project but on in some, the other projects get the
plugin's `false` written in their `ohmygame.json` first, so they keep it off;
a project that carries its own copy of the plugin, or whose file the app
can't read, is left alone. A project whose
`ohmygame.json` turned the plugin off (`"plugins": { "ohmygame/web-game-studio":
false }`) has its Skills off; turning one on there writes `"skills": { "<name>":
true }`, which outlasts that switch.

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
| `GET /skills/market?locale=` | The market's `{ status: "ok" \| "unavailable" \| "off", stale?, categories, collections, skills }`, in the locale |
| `GET /skills/market/asset?path=` | A cover or moving preview the index lists |
| `GET /skills/market/avatars/:id` | A publisher's GitHub avatar, by GitHub's id for them, for a publisher the index lists |
| `POST /skills/market/install` | Installs `{ id, scope, project?, replace?, rename? }` from the market, with the Skills it links to; with `collection: true`, `id` is a collection's. A name taken there is refused as `skill-taken`, with `conflicts`: the names a different Skill has, which `rename` installs beside as `<name>-<publisher>` |
| `POST /skills/market/update` | Replaces `{ id, scope, project?, confirmed? }`, installed from the market, with its newest version |
| `POST /skills/publish-github` | Publishes `{ scope, project?, names, repository?, title?, description?, cover? }`, the person's own Skills, from their GitHub account: one as `<login>/<name>`, several as a collection in `repository` (`cover` in base64). Answers `{ id, repository, release }`, or `{ id, repository, unchanged: true }` |
| `GET /skills/market/updates` | The market Skills installed anywhere that have a newer version: `{ id, name, scope, project?, version, latest, modified }` |
| `PUT /projects/:id/skills/:name` | `{ on }` for a Skill for every project, in that project |
| `GET /skills/:scope/:name/folder?project=` | The Skill's folder, for the desktop app to show it |
| `GET /skills/:scope/:name/files?project=` | A Skill's files, without hidden ones |
| `GET /skills/:scope/:name/file?project=&path=` | One of them. Text files come as `text/plain`, media with its type, everything with `nosniff` and a sandboxing CSP. |

A change restarts the sessions that load the Skill: every project's for a Skill
for every project, the project's for its own.

## Code

`src/daemon/skill-library.ts` (the library), `src/daemon/skill-routes.ts`,
`src/daemon/skill-market.ts` (the market), `src/daemon/skill-github.ts`
(publishing), `src/daemon/preinstalled-skills.ts`
(preinstalled Skills, with `scripts/pin-preinstalled-skills.ts` and
`scripts/prepare-preinstalled-plugins.ts`), `src/shared/skills.ts` (the
shapes), and in `src/daemon/app.ts`,
`projectPluginSkills`, which gives agent sessions plugins' Skills and these.
The page: `src/renderer/skills.tsx`, `skill-discover.tsx`, `skill-detail.tsx`,
`skill-add-dialog.tsx`, `skill-media.tsx` and `skill-publish.tsx`; saving as a Skill:
`src/shared/skill-request.ts` and `src/renderer/composer.tsx`. Tests:
`test/skill-library.test.ts`, `test/skill-market.test.ts`,
`test/skills-page.test.tsx`.
