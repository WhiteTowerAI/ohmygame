# Project archives

A project archive is a ZIP file that moves one project to another computer or
keeps a copy outside OhMyGame's data folder. **Export project** in a project
card's menu saves one for any project type. **Export project** in an open
project's name menu uses the same archive format and export service, after
saving the editors' changes. Selecting several projects on the Projects page
(a cover's checkbox, or ⌘/Ctrl- or Shift-click) offers **Export** and
**Remove** for all of them; Export saves one archive per project.
**Import ZIP** in the Projects page's **New project** menu creates a
new project from it, or from [any other ZIP file](#other-zip-files). You can
also drag one ZIP file onto the Projects page. Both entry points use the same
import checks. Import one archive at a time. A folder dragged onto the page
opens like **Import folder** (desktop app): as the project that already uses
it, or in the new-project dialog, which keeps the files where they are.

Start with `src/daemon/project-archive.ts`, `src/shared/project-archive.ts`
and `src/renderer/project-card.tsx`. The focused suites are
`test/project-archive.test.ts` and
`test/project-archive-ui.test.tsx`.

## Layout

An archive holds the project folder as it is, so unpacking it gives a folder
that opens as the project. OhMyGame's own files are in its `.ohmygame/`
folder, described in [runtime persistence](runtime.md#persistence):

| Entry                             | Contents                                                       |
| --------------------------------- | -------------------------------------------------------------- |
| `ohmygame.json`                   | The project's type and plugins, as in the folder.              |
| `.ohmygame/settings.json`         | The project's name and settings, as the project has them now.  |
| `.ohmygame/cover.webp`, …         | The cover, frozen cover, cover mode and logo, when it has them. |
| `.ohmygame/local/cover-auto.webp` | The last automatic cover, so the imported project has a cover. |
| everything else                   | The project's files.                                           |

The settings file looks like this:

```json
{
  "version": 1,
  "name": "Moon Garden",
  "kind": "web-game",
  "mediaModelDefaults": {
    "image": { "provider": "openai", "id": "gpt-image-1" }
  }
}
```

It holds the name, preview and run settings, media model defaults, the media
kinds turned off for the agent (`mediaGenerationOff`) and appearance: the keys listed in `PROJECT_SETTING_KEYS`. A key is present only
when the project sets it. The type is the one `ohmygame.json` names. `kind`
names the app's type where that file doesn't tell it: `web-game` or
`asset-canvas`, which it calls `general` (no `kind` is a General project), and
`plugin` or `godot-game` for a plugin's workspace or a Godot project from
before Godot was a plugin, which it can't name. A plugin's type comes
from `ohmygame.json` too; until the app reads the version it pins, the
imported project runs outside OhMyGame.

### Archives of the first version

Archives made before this layout are still imported. They hold a manifest,
`ohmygame-project.json`, with `format: "ohmygame-project"`, `version: 1`, the
same settings and the type (`type`, `pluginType`) under `project`, and
`cover.mode`; an `ohmygame.json` in the workspace names the type instead; the workspace below
`workspace/`; and the cover and logo as `cover.webp` and `logo.webp` at the
root. An older OhMyGame cannot import an archive of the current layout.

## What an export leaves out

- Dependencies and version control wherever they are: `node_modules` and
  `.git`.
- Build output and caches at the workspace root: `dist`, `build`, `out` and
  `.godot`. A game's own `levels/build/` stays.
- OhMyGame's files for this computer, apart from the automatic cover, plugin
  builds and the generation history at the workspace root: `.ohmygame/local`,
  `.ohmygame/build` and `.ohmygame/jobs` (`canvas/jobs.json` before beta.5.13).
- Environment files wherever they are: every name starting with `.env`.
- Symbolic links.
- Conversations, checkpoints and publish information, which live outside the
  workspace and hold absolute paths or belong to an account.

The rest of `.ohmygame/`, such as `.ohmygame/assets.json` and
`.ohmygame/asset-previews`, is kept so asset prompts and previews travel with
the assets, and so are the plugins the project carries in `.ohmygame/plugins/`. An archive from an older OhMyGame keeps them in `.data/`; they
move into `.ohmygame/` on import. `.gitignore`
files do not change what is exported.

Export fails while the project's agent is working. It also fails, before anything is downloaded, when
the archive would exceed the import limits described below.

Export counts every file's extracted contents, including the settings. It then writes the ZIP to a temporary file while counting
its actual bytes, including ZIP headers and compression overhead. Both size
checks finish before a download starts. The completed file streams to the
response and is removed after the download finishes or is cancelled. Export
requires temporary disk space for the ZIP; it does not hold the archive in memory.
In the desktop app, the app asks where to save the archive and writes it to
that file as it arrives, so a large project saves without first being held
in memory; the web build from Publish saves the same way. A browser collects
the download before saving it.

## Import

`POST /projects/import` takes the archive as the request body with the
content type `application/vnd.ohmygame.project-archive`. The upload streams to
a staging folder next to the projects, so large archives are not held in
memory. Import then works like **Duplicate**:

- the project gets a new id and is stored in OhMyGame's data folder;
- publish information is never imported;
- an archive of an Interactive Story, a type OhMyGame no longer has, imports
  as a web game; see [persistence](runtime.md#persistence);
- the cover is restored with its mode; one that is too large or not a WebP
  image is dropped, and the next automatic capture replaces it;
- the logo is restored when `appearance.logo` names one; when it is missing,
  too large or not a WebP image, the project shows its icon instead;
- preview readiness is checked again.
- it doesn't run until the person presses Play or sends a message: its
  dependencies aren't installed and its scripts don't run before then
  ([automatic policy](preview-runtime.md#automatic-policy-and-idle-collection)).

Settings pass the same checks as saved project settings, and an
`ohmygame.json` that can't be read is refused. An archive with a newer
settings or manifest version asks for an OhMyGame update. If any step fails, nothing
of the import remains; a staging folder left by a crash is removed on the next
start.

Extraction rejects paths with `..` segments, absolute paths, drive letters
and symbolic links, and creates every file exclusively. An archive
may hold up to 200,000 entries and 10 GB, counted for the upload and for the
extracted files. Version control and dependencies inside an archive are
skipped, as are `.ohmygame/local` and `.ohmygame/build` apart from the
automatic cover, at the root or in the one folder it holds, and Finder's
`__MACOSX/`. Other files, such as a hand-made archive's
`.ohmygame/jobs` or `.env`, are imported as they are; generation history in a
project's folder is that project's, so it needs no change.

### Other ZIP files

A ZIP file OhMyGame didn't make imports too. When its root holds only one
folder, as the ZIP file a file manager makes of a folder does, that folder is
the workspace and names the project; otherwise the root is, and the project is
named after the file, which the renderer passes as `?name=`. Finder's
`__MACOSX/` and `.DS_Store` don't count. The type is the one its
`ohmygame.json` names; without one, the plugin type that recognizes the files,
when exactly one does, as for **Import folder** (a Godot project is a Godot
project); otherwise a web game. An archive with no files is refused.

Earlier versions exported Interactive Stories this way, with `graph.json` at
the root; they import as web games.
