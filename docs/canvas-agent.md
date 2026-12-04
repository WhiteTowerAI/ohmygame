# Canvas And The Agent

Design and Asset Canvas keep their files in the project's `canvas/` directory; the agent reads and changes boards with `canvas_read` and `canvas_edit` (below).
The canvas renders those files and autosaves user edits into the same sources.
A workspace or board GET accepts an optional `knownRevision` from its previous
response. When disk contents match, the daemon returns HTTP 204. A changed
resource returns its current contents and revision, including external edits.

A board also takes edits as operations: `POST .../canvas/boards/:boardId/ops`
with `ops` and an optional `batch` name. The operations (`add-node`,
`update-node` with a JSON Merge Patch of the node, `remove-node`, `add-edge`,
`remove-edge`; `src/shared/canvas-core/ops.ts`) apply in order to the board as
its file is now, so they build on an edit of the file too, and the result is
checked once. A list that leaves the board invalid is refused with 400, one
naming a node or edge the board doesn't have, or already has, with 409; neither
writes. The reply gives the revision before and after, and `/canvas/events`
sends the operations with both revisions and the `batch` to every window. Its
other messages remain lists of what to read again. The editor still saves
whole boards with PUT; the new editor (canvas plan, PR 8) sends operations
instead. In development builds a board's options menu turns it on for a
project. Its store (`src/renderer/canvas-board-store.ts`) shows each change at
once, sends one batch at a time, applies the events in revision order, reads
the board again after a gap or a file edit, and undoes by sending the reverse
operations. `PUT .../boards/:boardId/view` keeps where this computer shows a
board, apart from the board and its revision. Its generation nodes use the same
forms as the editor (`src/renderer/canvas-generation-nodes.tsx`) and start their
runs with the same generate route once the store has sent what was typed; a
node's latest job shows on it, waiting and failed runs in its header.
`GET .../boards/:boardId/versions` lists every file each node's runs made,
oldest first, whatever the length of the job list. A node with more than one
steps through them in its header; showing another only changes its `assetId`,
so it undoes like any edit. A job the agent started through its tools records
`by: "agent"` (older jobs don't say), and a node showing such a file says
**Agent**.
Document, table, file and plugin nodes use the editor's components too
(`src/renderer/canvas-content-nodes.tsx`). Documents and tables still save as
their own files, as in the old editor; a node body follows only the document it
shows (`src/renderer/canvas-content.ts`), so typing in one doesn't draw the rest.
It shares the editor's add and context menus (`src/renderer/canvas-menus.tsx`)
and its clipboard format, so nodes copied in one editor paste in the other;
pasted, duplicated and Option-dragged copies each arrive as one batch.
Files dropped, pasted or uploaded go through the same import
(`src/renderer/canvas-file-import.ts`), and each import arrives as one batch.
A port adds a node that reads, or is read by, its node in one batch, and an
input port picks references by clicking nodes. A plugin node's lines go to
the input that reads each node.
A node's file opens full size, downloads or goes to another project the same
way in both editors (`src/renderer/canvas-media-viewer.tsx`), and an Asset
Canvas project's automatic cover follows the board's runs.
The media toolbar over selected images, videos or audio, and the dialogs its
tools open, are shared too (`src/renderer/canvas-media-tools.tsx`): what a tool
makes lands beside its file as one batch, and background removal adds a node
that reads the picture.
A selected group runs its nodes, each after what it reads and a few at a time.
An out-of-date node runs its chain again once confirmed, and an image can run
the chain after it once per picked image, each copy in its own group. Both
editors share the group run and these checks and dialogs
(`src/renderer/canvas-chain-runs.tsx`); the daemon runs a chain.

The agent can initialize a canvas when design or asset work needs it, without
requiring the user to open Design first.
The agent's media tools (`generate_image`, `remove_image_background`,
`generate_3d_asset`, `animate_3d_asset`, `generate_video`, `generate_audio`)
put what they make on the canvas, making it first when there is none. Each call
adds a generation node with its settings to the first board, or to `boardId`,
laid out beside the others, with `title` as its label. The node is then
generated as its own button would, so the run is in the canvas history and can
be retried there. With `nodeId`, the call makes a new version of that node:
the settings it gives replace the node's and the rest stay. An input file
that a node on the board made is referenced through that node, so the
connection shows. Any other file is recorded in `.ohmygame/assets.json` and
referenced by its ID. The result gives the path and the board, node and asset
IDs. A plugin's workspace keeps no canvas, so there the same settings make the
file directly. Local media can reference existing project-relative paths.
Before a 3D call, `inspect_media_models` with `media: "3d"` gives the model's
face count range and texture support, and with `media: "animation"` the moves
its library offers for a rig, by name.

New Asset Canvas boards start empty, and the canvas has no presets: the add
menu (`+`) adds single nodes. Ready-made workflows, such as a pixel character
with its action sheets, are Skills the agent follows to build them on the board
with the canvas tools ([Skills](skills.md)).

An Image node whose model declares settings of its own (a plugin model's
[`params`](media-provider-plugins.md)) shows choices next to the model and
text or numbers as fields, and labels its reference slots when the model names
them. The node saves only the settings changed from their defaults, in `data.params`
beside its `resolution` and `aspectRatio`, so a model can't name a setting of
its own either of those. Choosing another model keeps those it also declares
with a value that still fits.

Generation sends a node's prompt as it is: a node holds what its model is
asked. A prompt that still holds `{USER_ACTION}` can't generate until the
placeholder is replaced with the action.

Boards saved by earlier versions open in the current shape, and canvas_read
notes each node that changed:

- Image nodes that kept an Asset preset's settings (`presetId`,
  `promptExpanded`, `materialStyle`, `effectBasePrompt`, `effectColor`,
  `effectRhythm`, `actionDescription`) open with the prompt generation would
  have sent. A preset that wrapped the text a node linked to takes that text
  into the prompt and drops `promptSource`, and canvas_read lists which ones
  lost a link. An effect sheet keeps `transparentBackground: true`.
- Fields only the preset editor read go: an upload slot (`sourceInput`) that
  holds a picture opens as an asset node of it and an empty one as an empty
  text note, each titled with its `sourceInputLabel`, and nodes that read an
  empty slot read nothing in its place; `exampleImage`, `quickReskinMode`
  and an image's `pixelStyle` are dropped; a density group (`pixelStyle`) is
  titled after its density; a guide (`instruction` starting with
  `pixel-asset-template`, `asset-canvas-template` or `effect-library`) opens as
  a text note with its saved text; and an asset node's `examplePrompt` is
  dropped.

During desktop development, schema changes require rebuilding the host and
restarting the desktop app because renderer hot reload does not update the
daemon's validation schema.

```text
canvas/
  AGENTS.md
  README.md
  index.json
  boards/<board-id>.json
  documents/<document-id>.md
  tables/<table-id>.json
  schemas/{index,board,table}.schema.json
.ohmygame/assets.json   the project's media records, which the canvas refers to by ID
.ohmygame/jobs/         generation history, one file per job
.ohmygame/media/        media the canvas generates or copies in
```

`index.json` names boards, documents and optional tables. A board contains stable node IDs,
optional `title` and `description`, content, and references. Markdown bodies
are shared between document nodes. Connections for prompts and media are
derived from `promptSource`, `images`, `references`, and `source`.

Boards may also contain `group` nodes with `data.name`. A grouped node stores
`parentId` pointing to a group on the same board, and its layout position is
relative to that parent. Groups can be nested, but parent chains cannot form a
cycle. Group frames have width and height in the board file. The editor
supports grouping selected nodes, ungrouping, dragging nodes between groups,
copying group trees, and undo/redo. Deleting a group deletes its descendants.
Copied nodes go on the system clipboard in the canvas's own format
(`web application/x-ohmygame-canvas`), so another canvas pastes them as nodes.
Other apps get the picture when one image node is copied, or the words when
only text nodes are, and nothing else. The image viewer can also copy just the
picture.
Media toolbars move below the node when there is insufficient room above it.
When the generation form is open, the lower toolbar sits after the form and
follows its height and canvas zoom so it does not cover the inputs.
Select two or more nodes and use Group in the floating selection toolbar or Cmd/Ctrl+G to group them;
selecting one group shows a toolbar beside its frame with Run group (starts generation
for executable descendants, including nested groups) and Ungroup. The floating toolbar
also shows Ungroup when multiple selected nodes include a group.
Run group executes up to three ready nodes concurrently, including text nodes.
Nodes wait only for their own generation references; media jobs must finish and
their saved outputs must be synchronized before dependent nodes can start.
Failed or cancelled nodes cause their dependents to be skipped; independent nodes
still run. Circular generation references prevent the batch from starting.
Text nodes use their own selected model, falling back to the
[default language model](custom-models.md#global-and-project-defaults). Text,
Document and Table AI offers the providers' language models and the models of
coding agents that can run [sealed](coding-agents.md#sealed-turns), such as
Claude Code's and Codex's. A coding agent's model offers its own effort levels,
saved on a Text node as `params.nativeReasoningLevel` instead of
`params.reasoningLevel`.
With no model at all, the picker points to Settings → Providers and Agents,
and a generation answers 409 with `code: "no_text_model"`. A failure the
person fixes themselves (signed out, quota, rate limit, access, setup) carries
`errorCode`, the code chat uses (`src/daemon/agent-errors.ts`), and the canvas
shows chat's wording for it.
Each canvas job records `upstream`, what every node it read gave when it
started (`asset:<id>`, or a hash of the text). A node whose last finished run
read something that has changed since, and every node after it that made
something, shows **Out of date**; clicking that, which first asks and says how
many generations can run, or **Regenerate from here** in the node's menu, runs
the node and the nodes after it one at a time in the daemon
(`POST …/boards/:boardId/nodes/:nodeId/regenerate`, 202 with the planned node
ids). The first node runs again; the rest reuse their output when nothing they
read changed. A failure stops the chain before what reads it. On an image with
something after it that runs, **Run with several images** picks 2 to 10 PNG,
JPEG or WebP images from the project's media, its button saying how many generations can run,
and copies the chain once per image, each in
its own group below the original named after the image (keeping the pixel
density its groups gave each image), then runs every copy. A chain doesn't
write text, so neither Regenerate from here nor Run with several images is
offered, and the route answers 409, while a Text node a model writes or a
Document sits between the node and something that runs after it, or while the
nodes after it read each other in a loop.
Shift+Cmd/Ctrl+G ungroups selected frames. Double-click a group heading to name
it, and drag the heading to move its entire tree. The empty frame interior
allows marquee selection of its children. Dropping a node with its center
inside a frame adds it to the deepest containing group; dropping completely outside
removes it from that group. A frame expands after a child is moved across its
edge, up to the 4096 × 4096 layout limit. Frames also support manual resizing.
Shrinking a frame stops at the bounds of its children; resizing from the top or
left keeps the children fixed in canvas coordinates.

Generation nodes use these semantic board fields (runtime state and visual size
do not belong in the board file):

- `audio`: `prompt`, optional `kind` (`speech`, `sound-effect`, `music`), `promptSource`, `model`, `params`
  (the model's audio settings, such as `voiceId` and `speed`, `durationSeconds`,
  `loop` and `instrumental`), and generated `assetId`.

Every generation node, and a Text node, keeps what it asks its model for in
`data.params`: an image's `resolution`, `aspectRatio` and the model's own
settings; a video's `resolution`, `aspectRatio` and `duration`; a 3D model's
`targetPolycount`, `texture`, `pbr` and options such as `pose`; an animation's
`heightMeters` and options; a Text node's reasoning level. Boards saved with
these at the top of `data` open with them moved into `params`, asking the model
for exactly what they asked before, and canvas_read asks for them to be saved
that way.

One audio node makes speech, sound effects and music. An optional `kind` selects
the purpose and its default model; omit it for existing free-form or mixed audio.
The chosen model still determines its supported controls.
For a text-to-speech model, `prompt` is the line to speak word for word; for
the others it describes the audio. Options the model doesn't take are left
out of the request. Boards saved with the older `speech`, `sound-effect`,
`music` or `audio-scene` nodes open as audio nodes, and canvas_read asks for
them to be saved that way.

Text and Document nodes accept up to 14 connected Text, Document, Image or image
Asset nodes in `references` (`{ "type": "node", "nodeId": "..." }`). These
connections supply source material to AI generation. Connecting an image to a
Document adds a generation reference; use Insert image to put it in the Markdown.
Generation saves the current board and documents first, then reads the referenced
nodes' saved text, Markdown and actual image output from the workspace. A run
starts unless what its own node reads changed during the request; edits elsewhere
on the board don't stop it, so parallel chains don't stop each other. Image
references require a language model that accepts images. A node cannot reference
itself or, for Document nodes, another node pointing to the same document.

Each node's `position`, and the width/height of text, document, table and group
nodes, live in its board file. Media and generation nodes size to their content:
the editor ignores a width/height on them and canvas_read reports it. A node
without a position is placed automatically. Pan and zoom are not part of the
project: the app keeps each board's view in `canvas-views.json` with the
project's app data, and fits a board it hasn't shown to its nodes. A version 1
board, whose layout lived in `editor/<board-id>.json`, is rewritten as one file
the first time it opens, and its view is kept on that computer. A version 1
board that arrives in a project made from an example or an imported archive
keeps its nodes but not its view, which was made on another screen: it opens
fitted. The first fit follows nodes that grow as their images and documents
load, until they settle or the person moves the view.
The agent usually edits only the semantic files. Deleting a board or node
keeps its documents, tables and media.

Table nodes reference `tableId`; the JSON table is shared across boards. Each
column has a stable ID, title, type (`text`, `number`, `boolean`) and optional
width. Each row has a stable ID and `cells` keyed by column ID. Missing cells
and `null` mean empty. Keep IDs stable when changing data. Tables support up to
1,000 rows and 100 columns. Different cells merge independently; competing
cell edits, deletion versus editing, or incompatible type changes require a
version choice. Invalid or removed files preserve unsaved local table drafts.

The editor supports wrapping cells, fixed headers, column resizing, table
undo/redo, CSV import/export and rectangular TSV paste from spreadsheets. CSV
imports replace the contents and keep values as text to preserve leading zeros;
change column types explicitly when needed. Table undo is separate from board
layout undo. Text, document and table nodes can be resized in pointer mode,
reset to their default size, or opened for expanded editing.

Table cards show a read-only preview with the same header, reading frame and
footer as document nodes. Edit opens the expanded spreadsheet; Expand opens a
larger preview with an edit toggle. Selected nodes and expanded tables share an
AI instruction composer and model settings. Complete, validated AI output is
applied only when the saved source is unchanged. Otherwise it remains a candidate
for explicit adoption. Invalid or incomplete output preserves the table, and AI
instructions and valid candidates survive reloads. Adopting an AI draft is one
table undo step.

In the Select tool, left-drag on empty canvas draws a selection box; dragging a
node moves the selection. Shift-click, Cmd-click or Ctrl-click toggles a node in
the selection.
Middle-drag or hold Space and left-drag to pan without changing the active tool.
The hand tool also pans with a left drag. Right-click opens the context menu.
Space in fields, editors, buttons and media controls keeps its normal behavior.
Wheel panning and trackpad pinch zoom are available in either tool.

Use the pencil in a node header, or **Rename** in its context menu, to edit
its name in place. Double-click a group heading to rename it. Enter or leaving
the field saves, and Escape cancels. Leaving an automatic name unchanged lets it keep
following its source. **Copy node ID** in the context menu copies the stable ID.

Canvas generation prompts use Enter to generate and Shift+Enter for a new line.
Enter confirms an active input-method composition or a video `@` reference
suggestion before it can generate. Text and document content keep ordinary
multiline editing.

`.ohmygame/assets.json` maps asset IDs to readable names and project-relative
paths, with how each file was made. It is the project's one record of its
media: files the agent generates outside the canvas and files added in the
Assets panel are there too, and a board refers to any of them by ID.
Descriptions describe purpose; prompts record generation instructions.
Neither is a verified description of image pixels. The agent reads local
images when it needs to inspect appearance. The shared canvas reference type
`library` resolves through these records. Projects from before beta.5.13 kept
the canvas's entries in `canvas/assets.json`; they move into
`.ohmygame/assets.json` under the same IDs when the project loads, and a file
that can't be read stops the move and is left as it is.

Canvas media downloads use the node's custom `title` as the filename, falling
back to the original asset name when the title is blank or unusable. The preview
and context menu use the same name. Downloads retain the asset extension, remove
unsafe filename characters, handle reserved device names and limit the full name
to 200 UTF-8 bytes. Renaming a node does not rename the workspace file;
sending the asset to another project still uses its file name.

The editor supplies the current board path and selected node IDs as a
removable chat context. The agent reads current files before making changes.
Concurrent edits to different fields merge; competing edits require the user
to choose a version. A node type change is adopted as a whole when the other
version of that node is unchanged; competing edits during a type change require
a version choice. If combined edits create invalid node references, the editor
also requires a version choice and preserves the local recovery draft.
Invalid external edits leave the last valid canvas
visible with diagnostics. External node changes enter the canvas undo history.

Asset Canvas has **Canvas**, **Code** and **Assets** panels. Code shows the workspace
files and stays accessible when canvas loading or saving fails. Assets lists the
project's media and, as in a game, the asset sources of the plugins on in it; a
result added there goes in the project's media, ready for **From assets** on
the canvas. Switching
views keeps the canvas session, document generation state and local drafts.

Missing media files do not prevent the workspace from opening or the board
from being saved. The affected node keeps its ID and references, shows the
missing path, and can check the file again. Restoring the file also refreshes
its preview automatically. Generation, image insertion and export validate
the files needed for that operation; unrelated missing assets do not block it.
Deleting a node keeps the resource registration and file for reuse and undo.
An unused registration for a missing file does not block the editor. Remove
such a registration only after checking other boards and document links.
`canvas_read` still reports missing files as problems.

While a canvas is open, the daemon watches `canvas/` and `assets/` and batches
file notifications for 75 ms. Connected editors re-read the affected workspace,
board or generation history. Reconnecting and returning to a visible window
both reconcile current versions. A visible editor also checks every 60 seconds
to catch missed notifications and changes to referenced files outside these
directories. Each refresh uses the same draft and conflict handling as a manual
sync.

Loading, background synchronization and saving have separate recovery actions.
An initial load failure can reload the canvas. A failed background read keeps
the last valid board interactive and retries synchronization. A failed save
keeps the local recovery draft and can retry saving. Competing edits show
version choices without covering the canvas; choosing a version runs through
the same serialized storage session as saving and synchronization. Missing
document files or index entries also preserve unsaved Markdown drafts until
their sources are restored.

Document AI generation saves complete output only when the source document has
not changed. Truncated or interrupted text stays in an editable candidate draft,
with the specific failure reason, and never replaces the document automatically.
Candidates can be copied, discarded or explicitly adopted through the normal save
flow. Instructions, model settings and candidates are kept locally across reloads.
Retrying keeps the current candidate until another text result arrives; retry
results also require review. Responses with no document text preserve the document
and instruction and allow retrying or choosing another model. Thinking and tool
output are never used as document Markdown.

The agent reads and changes boards with two tools instead of writing their
files; the system prompt, `canvas/AGENTS.md` and the `ohmygame-studio` Skill
teach them. A project's `canvas/AGENTS.md` written before them has its lines
about writing files, laying out nodes and groups, and running `canvas_check`
replaced or removed when the canvas opens.

- `canvas_read` gives the canvas in brief: boards, documents and tables, and per
  node its ID, type, title, gist, the file it made, whether it is generating, its
  last run failed or it is out of date, and what it reads, followed by the
  problems in the canvas files: schemas, document and table references, asset
  paths and media types. It lists 120 nodes a board; `boardId` gives all
  of one board's, and `nodeIds` those nodes' full data. A project without a canvas
  is said to have none, and none is made. It is read-only and available in
  planning mode.
- `canvas_edit(boardId?, edits)` applies a list of edits as one list of board
  operations (`src/daemon/canvas-edit.ts`): all of them or none, with the
  problem named. `add` fills in a new node's defaults, an ID unless one is given,
  and a place beside the others; `asset` and `file` nodes take a project path.
  `update` takes a JSON Merge Patch of `data`, and moving a node into or out of
  a group keeps it where it is on screen. `remove` also drops what other nodes
  read from the node and its lines, and keeps what a removed group held.
  `group` puts nodes in a new group sized around them. `connect` and
  `disconnect` set what a node reads by the two nodes' types: prompt text,
  reference images, a source model or a plugin node's named input. A
  `document` node without a `documentId` makes a new document from `title` and
  `markdown`, written only once the edits are known to apply. It makes the
  canvas when there is none and returns the IDs it added. Document bodies stay
  Markdown files the agent reads and edits directly.

Generation is its own tool:

- `generate_canvas_media(boardId, nodeIds)` executes the saved settings of up
  to eight nodes when generation is requested, including necessary media for a
  game-creation request unless the user limits its scope. Listed nodes generate
  at once, except that a node using another listed node's output starts after
  that output is saved; it is skipped if that node fails. It shares canvas jobs, cancellation and
  history, materializes output in the project, and writes the output ID back
  to the node. Changing a file does not start generation. When the node is
  already generating, for example after the user pressed Generate, the call
  waits for that job instead of failing. Stopping the agent ends only its wait:
  a run already started finishes on the canvas, since the provider may already
  be charging for it, and a listed node still waiting for another's output
  does not start. When the node's current output came
  from identical resolved settings, it returns that output without another paid
  run; `regenerate: true` asks for a new variation. The canvas Generate button
  always starts a new run.

Both editors share nodes, documents, metadata, generation, history, clipboard,
file uploads and external file synchronization. An Asset Canvas project starts
with one empty board. Use the board switcher to add, switch, rename, reorder
or delete boards. A project always keeps at least one board, and its assets
and documents are shared across boards. Asset Canvas supports automatic covers and sending assets
to other projects. Game projects can also select a main game design document.

Dropping, pasting or uploading files imports Markdown and text files as
documents (up to 1 MB) and CSV or TSV files as tables (up to 4 MB). Images
(PNG, JPEG, GIF, WebP, AVIF, SVG), video (MP4, MOV, WebM), audio (MP3, WAV,
Ogg, M4A) and GLB models go to the project's media as asset nodes, up to 200 MB each;
`src/shared/media-files.ts` lists the media types, and the daemon checks each
file's data against its type. Any other file, such as a source file, font,
archive or editor project, is copied into the project under
`.ohmygame/media/files/` (a repeated name gets a `-2` suffix) and shown as a file node whose `data.path` is that
project-relative path. Like OhMyGame's other media it travels with the project
but no build ships it; the game uses a file by copying it into its own files.
Files imported into `assets/files/` before this stay there and keep shipping
until they are moved or deleted. File nodes stay in their project:
pasting one into another project is refused. `canvas_read` reports a file
node whose file is missing. System files such as `.DS_Store`, `__MACOSX` and
hidden entries inside a dropped folder are left out.

Dropping or pasting a folder asks first, because a folder is easy to drop by
mistake. **Import folder** copies it there, into a folder of its own name, with
its structure intact, so files that refer to each other by relative path (a glTF
with its textures, a sprite atlas, an engine asset pack) keep working, and adds
one folder node (`data.directory: true`). A repeated folder name gets a `-2`
suffix. Folder imports take up to 5,000 files and 2 GB at a time.
**Import files separately** imports each file as above, and **Cancel** imports
nothing.

Hold Option (Alt on Windows and Linux) when starting a node drag to pull out
copies. Copies keep node content and the assets they show, use new IDs, and drop
all connections, including connections within a copied selection. The originals
stay in place. Releasing at the starting position cancels the copies; a completed
drag is one board undo step. If the copies would exceed the 2,000-node limit,
the editor rejects the drag and keeps the originals in place.

## Connecting And Editing Nodes

Canvas ports appear beside a node while it is hovered or is the only selected
node, and when a port has keyboard focus. Each port keeps the same on-screen size
at any zoom and has a larger pointer area than its icon. Node labels, story
scene titles included, also keep their on-screen size: a label is as wide as
its node, the title keeps its room and the kind and size tags beside it drop
out whole when they don't fit, and below 30% zoom only selected nodes show
their labels. Connections end at the
node's left and right edges, independently of the outside port icons. Drag from
either an input or an output to connect compatible nodes. Click a port, or focus
it and press Enter or Space, to add a compatible context or continuation node.
Creating that node also establishes its reference as one undo step; it does not
start model generation. A plugin's node ([Canvas nodes](plugins.md#canvas-nodes))
has one input port per input it declares.

Choose **Pick from canvas** in a node's instruction editor, or in its input port
menu, to select sources on the current board. Compatible nodes stay readable and
show an outline on hover, linked references have a solid ink outline, the target
has a dashed outline, and incompatible nodes fade. Clicking an existing
reference removes it. The selection bar shows how many references are linked.
**Return to node** brings the target back into view; **Done** or Escape ends
selection and restores its panel. Connection type, duplicate and model-capacity
checks also apply here.

![Canvas reference selection with linked and pickable sources outlined](assets/canvas-reference-selection.png)

Hover over a connection to highlight it; after a short pause, a scissors button
appears. Clicking it removes the underlying reference. A selected connection
also exposes this button, and Delete/Backspace and board undo/redo remain
available. Running target nodes keep their inputs protected until generation
finishes.

Text instructions and media prompts have a wider editor centered below the node.
Its corner holds **Pick from canvas** and **Expand prompt editor**, so neither
adds a row above the prompt. The expanded editor retains references, model
settings and generation controls. Escape returns to the canvas and restores
focus. Prompt keyboard shortcuts and input-method composition behave the same in
both views; video reference suggestions handle Enter and Escape before the
editor does.

### Dedicated background removal

**Image tools → Remove background** creates a processing node with one source
and an explicit model choice; creation alone does not submit it. Model selection
is separate from image generation defaults. The node has no prompt or output
size controls and preserves its model if that provider becomes unavailable.
Its stored image data adds `backgroundRemoval: true`, keeps `prompt` empty and
uses one `images` reference. Required `params.resolution` and `params.aspectRatio` stay
in the file but do not resize processing output. Prompt sources are
rejected. Ordinary image nodes retain their behavior. The item is disabled when
no connected provider offers a background removal model.

Agents use `list_background_removal_models` to discover available selections,
then `generate_canvas_media` for saved nodes and shared recovery, or
`remove_image_background` for a direct call. See the [provider contract](media-provider-plugins.md#background-removal-api-227)
for source normalization, output checks and receipt ownership. A direct call is
not a retry of an earlier call: after an uncertain failure, inspect the original
job/provider result before starting new paid work.

The same node in English/dark and Chinese/light appearances:

![Background removal in English](assets/background-removal-en.png)
![Background removal in Chinese](assets/background-removal-zh.png)
