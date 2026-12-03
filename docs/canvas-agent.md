# Canvas And The Agent

Design and Asset Canvas share a project directory the agent edits with its ordinary file tools.
The canvas renders those files and autosaves user edits into the same sources.
A workspace or board GET accepts an optional `knownRevision` from its previous
response. When disk contents match, the daemon returns HTTP 204. A changed
resource returns its current contents and revision, including external edits.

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

New Asset Canvas boards start empty. Asset presets come from the bottom-toolbar
picker, grouped into preset packs. A pack is one style from one source; search
looks through every pack. A preset is a workflow, not a single node: it adds
its nodes, already linked, in one group named after it where the view is. The
add menu (`+`) keeps to single nodes.

- **Pixel art** uses the project's image model with the pixel style below. It
  has one workflow for each category (characters, animation, terrain, objects,
  creatures, scenes, outfits) and one for effects. A category workflow is a
  guide, one reference picture and each of the category's generators reading
  it; animation makes one action (walk) left to right, reference, sheet and
  the GIF it becomes, each under the step that works on it, and outfits is
  a person, an outfit and the result. Effects is a guide over one finished example
  (its sprite sheet with the prompt that made it, beside its GIF), then the
  person's own group: the four steps from a sprite sheet to a checked GIF in a
  row, with an editable effect prompt under the first.
- Each project plugin with [`canvasPresets`](plugins.md#canvas-nodes) adds a
  pack named after it, its presets in the order it lists them, each card
  showing the plugin's preview picture. A plugin that is missing or off in
  the project has no pack. PixelLab appears here once the project uses a version
  of the plugin that contributes presets.

Presets add ordinary nodes, so a board stores nothing about the preset or pack
that made them. Their guides and steps are text nodes written in the
interface language at the time, which the person can edit; they do not change
language later.

An Image node whose model declares settings of its own (a plugin model's
[`params`](media-provider-plugins.md)) shows choices next to the model and
text or numbers as fields, and labels its reference slots when the model names
them. The node saves only the settings changed from their defaults, in `data.params`
beside its `resolution` and `aspectRatio`, so a model can't name a setting of
its own either of those. Choosing another model keeps those it also declares
with a value that still fits.
Canvases made by the Home templates of earlier versions still open as ordinary
boards. Their introduction text nodes use `pixel-asset-template:<category>` to
render localized guidance; their saved text also preserves the introduction for
file-based readers. Their density groups keep `data.pixelStyle` for the group
label and the palette check.

Template example images are served from
`https://assets.ohmygame.ai/template-examples/pixel/` rather than bundled. The
editor keeps a copy of each example it shows or uses on the device, so templates
still open and generate from examples they have used before without a connection.
An example never loaded before reports that it could not be loaded.

Pixel presets use one pixel style. The prompt sets a logical design size and a
palette budget, then requires uniform nearest-neighbor enlargement: medium
square-pixel clusters, 2–3 hard-edged tones per major material, and at most 16
colors plus one plain background color or transparency. Character, creature,
environment, object, and animation prompts each get their own detail rules.
Environment and object prompts do not receive human facial rules. References
supply subject design and essential colors, even when the source is already
pixel art; the pixel style determines rendering complexity. Portraits and
reference-sheet close-ups keep the same pixel scale and detail budget.
Check pixel art uses the color budget a node's prompt states ("Use no more than
16 colors"). Earlier presets keep their saved coarse, classic, or detailed
budget. For other images and selections with different budgets, the check
reports color counts without a shared palette limit.

Subject consistency means retaining the hairstyle or head silhouette, body
proportions, main costume shapes, primary color blocks, essential equipment,
and a few defining markings. It does not require copying every facial detail,
accessory, seam, or pattern. Reuse the same simplifications across views, action
frames, and close-ups. Pixel construction takes priority over detail reduction:
silhouettes, diagonals, curves, and internal color boundaries use visible
square-pixel clusters and stepped contours. Simplifying features must not turn
them into smooth flat vector shapes. These are prompt instructions, not
additional provider controls or image post-processing.

Prompts distinguish each cell's logical size from the complete sheet. Animation
uses four columns and three rows of 64×64 cells; creature sheets use four by
four, and item sheets four by three. Tilesets use 32×32 tiles. Nine-scene sheets
use a square three-by-three composition with 160×160 panels. Reference sheets
use a complete 16:9 logical canvas and separate full-body sprite budgets. Explicit
tile sizes and atlas layouts override these defaults. Visible pixel block size
comes from the complete logical canvas and actual output dimensions, with plain
margins if needed to preserve square pixels, rather than fixed output-width hints.

A preset writes its whole request into the image node's prompt when it adds the
node, and generation sends the prompt as it is: a node holds what its model is
asked. The Effects generator's prompt includes the sprite-sheet and
transparency instructions, and the node sets `transparentBackground: true`.
Images that earlier versions saved with `data.pixelStyle` keep it for palette
checks. Saved prompts stay as edited; add the preset again to use the updated
defaults. Empty optional requests use reference-based instructions instead of
unresolved placeholders; a continuous-action prompt can't generate until its
`{USER_ACTION}` is replaced with the action.

Boards saved before this kept a preset's settings on the node (`presetId`,
`promptExpanded`, `materialStyle`, `effectBasePrompt`, `effectColor`,
`effectRhythm`, `actionDescription`) and expanded them when generating. They
open with the prompt generation would have sent. A preset that wrapped the text
a node linked to takes that text into the prompt and drops `promptSource`.
canvas_check notes each node, and which ones lost a link.
These are prompt targets:
image generation does not enforce palette limits or guarantee logical dimensions.
The animation presets include idle, walk, run, attack, hurt, and down. Walk and
run specify one complete two-step cycle across 12 chronological frames, facing
screen-right with consistent near/far leg identities. Walk fixes the head, torso,
and hips while the arms and legs animate around them. Run adds grounded landing
compression, knee passing, and brief low flight. Both alternate the limbs in the
second half and avoid duplicating the first frame.
Custom actions retain a fixed camera and scale while allowing the body movement
required by jumps, rolls, crouches, or falls. Only inherently repeating actions
need to connect the last frame to the first.

Older boards are not migrated. Existing introduction nodes using
`asset-canvas-template:<id>` and `asset-canvas-template:free-image:<style>` remain
readable, and groups without `data.pixelStyle` keep their existing meaning.
Saved prompts and node references stay as stored. During desktop development,
schema changes require rebuilding the host and restarting the desktop app because
renderer hot reload does not update the daemon's validation schema.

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

Boards may also contain `group` nodes with `data.name` and the optional pixel
density marker `data.pixelStyle`. A grouped node stores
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
for exactly what they asked before, and canvas_check asks for them to be saved
that way.

One audio node makes speech, sound effects and music. An optional `kind` selects
the purpose and its default model; omit it for existing free-form or mixed audio.
The chosen model still determines its supported controls.
For a text-to-speech model, `prompt` is the line to speak word for word; for
the others it describes the audio. Options the model doesn't take are left
out of the request. Boards saved with the older `speech`, `sound-effect`,
`music` or `audio-scene` nodes open as audio nodes, and canvas_check asks for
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
the editor ignores a width/height on them and canvas_check reports it. A node
without a position is placed automatically. Pan and zoom are not part of the
project: the app keeps each board's view in `canvas-views.json` with the
project's app data, and fits a board it hasn't shown to its nodes. A version 1
board, whose layout lived in `editor/<board-id>.json`, is rewritten as one file
the first time it opens, and its view is kept on that computer.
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
`canvas_check` still reports missing files as diagnostics.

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

Three tools supplement ordinary file editing:

- `canvas_initialize` creates the file contract and an empty board on demand,
  preserving existing content. It is unavailable in planning mode.
- `canvas_check` validates schemas, document/table references, asset paths and media
  types. It is read-only and available in planning mode.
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
and documents are shared across boards. The Asset presets picker adds a workflow
to the current board. Asset Canvas supports automatic covers and sending assets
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
pasting one into another project is refused. `canvas_check` reports a file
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
in the file but do not resize processing output. Prompt sources and presets are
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
