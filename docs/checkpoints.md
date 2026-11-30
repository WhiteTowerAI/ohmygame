# Turn file changes, Undo and Reapply

Each consumed user message has a checkpoint before model/tool execution. Its
turn ends at the next consumed message's checkpoint, or at the final snapshot
when the run settles. A compact summary below each finished turn shows the file
count and green/red added/removed line counts in a subtle bordered panel,
collapsed by default. Select the summary or its right-hand arrow to expand the
file list and reveal **Undo** / **Reapply** below it. Long lists scroll within
280px; select anywhere on a file row, including its counts or arrow, to open or
close its diff. Hover and keyboard focus highlight the whole row.
Added text files show `+N -0`; the response copy button and timestamp follow
the panel. Failed and cancelled turns also capture their partial file changes.
If either checkpoint fails, the range is unavailable; a failed before checkpoint prevents inference
and tool execution.

![Turn file changes and an expanded diff](assets/turn-changes.webp)

Tool groups expand into an internally scrolling list capped at 280px. Successful
`edit` and `write` calls show their own line counts immediately after the tool
label, when available. The expand arrow appears to the right of the label and
counts on hover or keyboard focus. Counts match the label color at rest and
turn green/red on hover or keyboard focus.
They appear as soon as that call completes, while the rest of the turn can still
be running. Expanding the call shows its actual Diff with the same green/red
view as the turn summary. Tool previews retain up to 300 lines and 32,768 text characters;
truncation does not reduce the full line counts. Pi's unified patch and older
numbered Diff records are supported in both live events and history. An executing
or failed call does not show successful change counts or a completed Diff.
These counts describe individual calls; the turn summary describes the net file
changes, including changes made outside tools during the turn. Counts are saved
with the turn end, so showing history does not scan the current workspace. Older
sessions without saved summaries automatically load their statistics even while
collapsed; these immutable summaries stay visible across workspace refreshes.
The expanded list also loads each path's current state. Binary and oversized
files show a dash in place of unavailable line counts; they do not invent counts.

**Edit message** changes the conversation branch and sends the replacement
prompt using the current workspace. It preserves files. **Undo** is a
separate, explicit action that preserves the conversation. It saves the current
editor first, stops the preview, restores the selected turn's changed paths,
and reloads workspace editors. The model receives a persistent notice to inspect
the current files before continuing. Ordinary Undo runs directly; only conflicts
require a choice. **Reapply** restores the files actually undone to their exact
contents immediately before Undo, including later edits that were explicitly
overwritten. It preserves the conversation and files left alone by Undo. After
Reapply, Undo is available again. Partial Undo and **Undo the rest** keep a
separate pre-undo snapshot target for each affected path, so Reapply can restore
both operations together. Repeating Undo on a file/folder replacement updates
related paths to the latest pre-undo structure. Targets persist across daemon
restarts. A turn whose file history was cleared shows a notice in place of its
file list and has no Undo or Reapply; see
[Clearing the file history](#clearing-the-file-history).

## Later edits and running work

Undo compares current files with the turn's after checkpoint. If a changed path
has later edits, the first attempt reports conflicts without writing any files.
The user can keep those paths and undo the others, or explicitly overwrite the
conflicts. Overwrite names the conflict paths the user was shown; new conflicts
require another confirmation. **Undo the rest** handles paths kept by a partial
undo. A turn can also be undone again if its changes were brought back by a later
restore. Its original Diff remains available. Reapply compares undone paths with
the
turn's before checkpoint and uses the same keep/explicit overwrite choices if
files changed after Undo. Keeping Reapply conflicts leaves those paths available
for a later attempt; paths already at their target are cleared without writes.

![Undo conflicts after a later edit](assets/turn-undo-conflict.webp)

Chat has no action that rewinds the conversation and the workspace together.
Editing a message always preserves the workspace, and Undo is the only way to
take files back. The daemon keeps the conversation restore route below, and still
reads conversations that an earlier version rewound with it.

Undo and Reapply are unavailable while agents, generation jobs, or publishing
are running in the project. Agent turns in different conversations of one project run one at a
time. Queued and steering messages get their before checkpoint when consumed,
not when enqueued. Each range is linked by checkpoint entry IDs, which remain
the same when the live conversation is reloaded from disk.

Checkpoint boundaries drain daemon HTTP handlers and canvas generation output
saves, including saves whose job already reports cancellation. A generation
still waiting for its provider holds nothing: when it finishes, it saves its
output as a workspace write, which waits for a snapshot under way and is drained
by the next one. Its output belongs to whichever side of a turn's checkpoints
the save lands on, like an editor save. An output saved after the turn that
started it ended is not part of that turn; undoing the turn reports the board
and asset files it changed as later changes. Ordinary snapshots
keep preview servers and pages running, including while a server is starting;
chatting or opening a turn's file changes does not restart the game. Source edits
use the development server's HMR or the static preview's file refresh. Explicit
Undo, Reapply and Restore stop the preview until the user resumes it.

Requests that arrive during a checkpoint wait or go on depending on what it
does to the files. A snapshot only reads them: project reads go on, and
writes wait for it to end. Undo and Reapply replace them: reads wait for the
restored files, and writes are refused. A request that waits more than two
minutes gets `409 workspace_busy`.

Daemon project requests use `x-workspace-version`. Undo and Reapply change this
version and emit `workspace.restored` with the version and changed paths. These events are
sent after the workspace lock is released, so editors can remount and read the
restored files; delayed writes carry the version of the editor that
created them and receive `409 workspace_stale` after restoration. Unsaved canvas
recovery drafts use that version in their local storage keys, so an old draft
cannot silently reappear after Undo or a daemon restart. Generation instructions
and candidate history remain available for explicit adoption.

External editors and commands outside the daemon remain independent. Checkpoint
file signatures and content checks detect conflicting changes during restoration;
an operation rolls back when possible rather than silently overwriting them.

## Storage and file scope

Snapshots live in a checkpoint store outside the workspace. The workspace does
not need Git; snapshotting never writes its `.git`, branches, index, or
`.gitignore` files.
Explicit Undo, Reapply and Restore can restore `.gitignore` alongside other
project files. This is internal snapshot storage rather than a user-facing Git
workflow. File modes retain only whether a file is executable.

### Where the store is

Projects share a store, so a file that several projects, or several
snapshots, hold is kept once. The project's storage folder names its store and
its history in `checkpoint-store.json`,
`{ "version": 2, "store": { "kind": ..., "root"? }, "history": <uuid> }`:

- `data`: the store is `<data>/checkpoint-store`, found from the project's
  storage path, `<data>/projects/<id>`, so that a moved data folder still
  finds it. Every project keeps its history here unless the next rule applies.
- `volume`: the workspace is on another volume, and a file cloned there, in
  `<volume>/.ohmygame-checkpoints/`, shows that the volume can clone. The
  store is `<volume>/.ohmygame-checkpoints/<installation>`, hidden on
  Windows; the installation id is in the data store's `store.json`, so two
  installations never share a store. Being on the workspace's volume lets
  snapshots and restores clone large files instead of copying them. A volume
  that cannot clone, such as NTFS, exFAT or a network share, or whose root
  cannot be written, uses the `data` store: its history would gain nothing
  there. The folder made for the check is taken away again then, unless
  something else was put in it.
- `beside`: without a data folder (tests), `<storage>/checkpoint-store`.

The history is never kept inside the workspace, which the user copies, shares
and puts under version control as they see fit.

### Store layout

```
store.json                 { "version": 2, "installation"?, "created" }
index.sqlite               every object: what it is, where its content is,
                           and the content of small objects and of deltas
files/ab/<38 hex>[.zst]    blobs larger than 64 KiB, as they are or zstd-compressed
histories/<uuid>/
  head                     the newest snapshot
  commits                  optional clear cutoff on the first line,
                           then the retained snapshot IDs, one per line
  owner.json               the storage folder that owns the history
  stat-cache.json, unfinished.json, cleared.json, pruned.json
  migrated.json            what the move from an earlier version did
  migrating.json, quarantine/   while moving from an earlier version
tmp/
```

Object ids are Git's, of the same content, so snapshot ids in session files do
not change with the store. `index.sqlite` (`src/daemon/checkpoint-index.ts`)
has one row for each object, with its type, size, where its content is, what
it takes on disk and when it was written. It runs in WAL mode with
`synchronous=FULL`, so a change it reports done survives a crash, and with
incremental auto-vacuum, so removed objects give their room back. Its layout
version is SQLite's `user_version`. When an existing store's index is missing
or unreadable, the daemon reports that the store is unavailable and preserves
its files for recovery. Only initialization of a new store creates an index.

An object is kept in one of three places (`src/daemon/checkpoint-content.ts`):

- **Inline**: trees, commits and blobs up to 64 KiB are kept whole in the
  index, zstd-compressed when that makes them at least 10% smaller.
- **File**: a larger blob is a file under `files/`, without a header, so a
  restore can clone it. The restore verifies the clone's content before it
  replaces a workspace file. A snapshot of a large file clones the workspace file
  into the store where the volume can: on APFS (`clonefile`) and ReFS
  (`FSCTL_DUPLICATE_EXTENTS_TO_FILE`) through the native module in
  `native/file-clone`, and on Linux through `copyFile` with
  `COPYFILE_FICLONE_FORCE`. A clone takes no room until one side changes, so
  such an object is kept as it is and marked shared. Where cloning fails the
  file is copied, and compressed when zstd makes it at least 10% smaller,
  judged on its first 64 KB first, so that media files are not compressed in
  vain. A large blob is compressed and read back as a stream, with its size
  in the zstd frame header.
- **Delta**: an older version of a file or folder, kept in the index as what
  turns a newer version back into it (`src/daemon/checkpoint-delta.ts`).

After each snapshot, every file and folder it changed has its previous
version made a delta from the new one, in the snapshot's queue. The newest
version is always whole, so restoring the current state or a recent turn
reads no deltas, and an edit of a few bytes to a large file costs about as
many bytes in the store. A delta is kept only when it is at most half of
what the older version took, after it was applied and checked; no chain is
more than 50 deltas long, so a version further back stays whole. A version
whose base is made a delta in turn now reaches it through that base. A blob
that zstd cannot make smaller, such as an image, a version smaller than
256 bytes and one larger than 32 MiB are not made deltas. The encoder caps
its block index, yields during long matches, and keeps a version whole when
encoding runs out of time. Reading a delta checks the declared target size
against the index before allocating memory, then checks the result against its id. A
version that a newer one replaced, or whose file the workspace no longer
holds, is no longer marked shared: its clone now takes room of its own. Such
a version that stays whole, as one past the deepest a chain goes does, is
compressed when that saves enough, and the compressed file is read back and
checked against its id before it replaces the other.

A copied project folder names the same history. When a project opens a
history that `owner.json` gives to another storage folder that still names it,
the history is copied to a new id, and both projects keep their snapshots; when
that folder is gone, the project takes the history over. Removing a project
removes its history; the next sweep frees what only it needed.

### Removing unused objects

A sweep marks what every history of the store keeps (its `commits`, `head`
and the target of an unfinished restore, after the prune below rewrote
`commits` to the snapshots it keeps) and removes the rest that is older than
24 hours. An object that deltas are made from is not removed before
them: each of them is first kept whole, or removed when it goes as well, as
the sweep removes the deepest deltas first. A file is moved aside before its
row is removed, so a file another program holds open is left, and the index
then gives the room back to the disk. A snapshot being taken registers the objects it reuses, and an
object is checked and removed under the same lock with which a snapshot finds
it, so a sweep never removes what a snapshot is about to name. Objects a
restore cloned are dated when they are cloned. A history whose project
folder is gone is eligible for removal an hour after its last update, including
when an interrupted migration left it behind. A descriptor in another project
folder that names the same history in the same store keeps it live. An
unreadable descriptor in a possible owner's folder postpones deletion.
Cleanup previews only read the object index. A sweep can remove old temporary
files, and leaves published blobs without index rows available for backup recovery.
The store publishes copied histories, ownership changes, and migration records
between sweeps. A sweep leaves the clear cutoff and commit list alone while any
surviving history in the same store is still migrating.

### Moving from earlier versions

Earlier versions kept a Git repository at `<storage>/checkpoints`. When the
daemon first opens such a project it moves the records over at once and
reads the old objects through the repository until they are all moved: the
daemon moves every project in turn in the background after it starts, four
workers to a project, and removes each object from the old repository once
the store has it and checked it, so the repository itself records how far it
came and an interrupted move goes on where it stopped. An object that cannot
be read is moved to `quarantine/` in the history. An object is removed from the old repository only after the store wrote it,
synced its file and folder, committed its row durably and read it back whole
through the path every read takes; anything else leaves it in the repository
for the next attempt. A repository with Git pack files is left intact and
the daemon reports that it cannot migrate those objects. Unreadable cutoff
records are preserved without blocking snapshots. When the move is
done, `migrated.json` records how many objects were moved and quarantined.
Once, after that, the history's snapshots are made deltas of the ones after
them, in the order they were taken, and the large files of the newest
snapshot that still match the workspace are made clones of it, so the store
takes what it would have taken had it always been this version. Closing the
app, or removing the project, stops a move, or the work after it, at the next
object; it goes on the next time the project is opened. A version
that still uses the old repository after a downgrade starts a new one; moving
to this version again merges it, and the newer head wins.

Snapshots include creative project files and workspace asset metadata. They
exclude `node_modules` and `.git` anywhere, and these paths at the workspace root:
`dist`, `build`, `out`, `.godot`, `.ohmygame/local`, `.ohmygame/build`, the
project's cover and logo in `.ohmygame/`, `.ohmygame-install-pending`, and
`canvas/jobs.json`.

Snapshots also leave out what the workspace's `.gitignore` files ignore, at any
depth, with Git's rules: the deepest `.gitignore` that matches a path decides,
`!` patterns re-include, and nothing below an ignored folder is read. This works
without a Git repository. `.git/info/exclude` and global Git excludes are not
read, because they differ between machines. Two kinds of path are always
recorded whatever a `.gitignore` says: `.ohmygame/` and `canvas/` at the
workspace root, which OhMyGame keeps together with the assets they describe, and the
`.gitignore` files themselves. So the plugins a project carries, in
`.ohmygame/plugins/`, are in its snapshots, apart from any `node_modules`. A `.gitignore` that is not a regular file, cannot
be read, or is larger than 1 MiB ignores nothing.

Each directory's `.gitignore` is recorded before its other entries, and its
stored content supplies the rules for that snapshot, also if an external editor
changes the file during the scan. Because every snapshot holds the `.gitignore`
files that applied when it was taken, Diff, Undo, Reapply and Restore leave out
any path that the `.gitignore` files of any snapshot they compare ignore. A turn
that adds `cache/` to `.gitignore` therefore neither lists nor takes back the files in `cache/`, and
a turn that stops ignoring `*.log` does not list the logs it then writes.
Ignored files are never written or removed, and a file that must come back
where a folder holds ignored files is refused, as with excluded files. Undo and
Reapply name a file of the turn that the current `.gitignore` ignores as one
they cannot put back, so the user can keep it and undo the rest. These conflicts
count as kept files even though they are omitted from the current Diff. Snapshots
taken before this rule existed may hold files that are ignored now; Restore
does not put these back either. Ignored generated assets, such as images
matched by `*.png`, are not recorded, so Undo cannot bring them back.

A snapshot lives as long as something names it. After a completed run, at most
once a day, the daemon removes the stored objects that no snapshot it keeps
needs. It keeps every snapshot named by an OhMyGame entry on any branch of any
of the project's session files, read as text so that no file is rewritten; a
line that is not JSON is passed over, as Pi passes it over. It also keeps the
newest snapshot, the recovery target of an unfinished restore, every snapshot
handed out while the prune runs, and everything written in the last 24 hours
with all it needs: the snapshot that closes a turn is recorded only when the
run ends. Concurrent cleanup requests for the same project share one running
pass. What the named snapshots need is worked out beside other operations;
object enumeration, final reachability checks and removal run in the project's
checkpoint queue. That phase is left for a later run when an agent, Undo,
Reapply, Restore or project removal is under way. A named object that exists but
cannot be read stops the prune before anything is removed.

Conversations cannot be deleted, so pruning only frees snapshots that no entry
ever named, such as those taken to show current file states or left by failed
runs. Turns stay undoable for as long as their conversation exists, and the
store keeps every version of every file that a turn boundary recorded, until
the user clears the file history. Commits
keep their parent links, so Git tools reading the store stop at a pruned
parent.

### Clearing the file history

**Project settings → General → File history** shows how much disk the
project's file history takes, and **Free up space…** removes the older part of
it. The project's files and conversations are not changed. The dialog offers
7 days, 30 days, 90 days, 1 year or a date, and estimates the net space freed
and how many turns would lose their Undo. The estimate allows for space needed
to keep versions whose delta bases will be removed. It may be lower than the
space reclaimed after compression. The clear button stays off until those
figures are available, and when there is no space to free or undo history to clear.
A custom date can be today at the latest. A clear waits while agents, generation jobs, publishing or a workspace
operation are under way.

A turn belongs to the cleared time when the entry of its checkpoint was
written before the chosen time; that entry is written when the message is
consumed. The time of a turn's own entry is used rather than that of its
snapshot, because a turn begins with the snapshot the turn before ended with,
which is older. What an entry from the chosen time on names stays whole, and
so does what the last 24 hours wrote. A turn that began before the chosen
time can no longer show its file list, be undone or reapplied, also after a
restart: the conversation shows **The file history of this turn was cleared**
in place of the list and its buttons, and the routes answer `404` with
`checkpoint_cleared`. The count of files it changed stays, and Reapply of an
earlier Undo is gone with it. A store that lost a snapshot for another reason
still answers with its own error.

A plugin change is judged the same way, by when it was made: one made from
the chosen time on stays undoable although it may begin with an older
snapshot, since a snapshot of an unchanged workspace is reused. One made
before shows that its file history was cleared in **Plugin changes** and has
no Undo.

The store updates the clear cutoff and retained snapshot IDs together in
`commits` before removing objects. It also reads older cutoffs from
`cleared.json`. A clear that stops during object removal still shows those
turns as cleared. A file another program holds open, as a virus scanner can on
Windows, is tried again a few times and otherwise left for the next clear or
prune.
Clearing again for an earlier time removes nothing and leaves the record as it
is; a time ahead of now is refused. Clearing by hand does not change when the
automatic prune next runs. What the last 24 hours kept from a clear is removed
by the next automatic prune, which leaves out what a clear took as well.

### Clearing the file history automatically

**Settings → General → File history → Clear old history automatically** is
7 days on a new installation, and off on one that had projects before this
default existed, so that an update never clears history that was kept: the
first time the daemon starts with a data folder that records no choice, it
records 7 when the folder has no projects and off when it has some. Set to
7 days, 30 days, 90 days or 1 year, it clears every project's file history
from before that long ago, as a clear by hand would.
Turning it on, or choosing a shorter time, asks for confirmation first. The
choice is kept in `file-history-settings.json` in the data folder, as
`{ "version": 1, "autoClearDays": n }`; a file that cannot be read clears
nothing and is left as it is until the user fixes or removes it.

Choosing a time clears each project in turn at once. After that, the clear
goes with the automatic prune: after a completed run, and for every project
when the daemon starts, at most once a day each, it removes the history from
before that many days before now. Like a clear by hand, it records the time
first, waits while agents, generation jobs, publishing or a workspace
operation are under way, and tells an open conversation through
`history.cleared`. The cleared time only moves forward: a later clear by hand
or a longer setting does not bring cleared turns back. Project settings say
when a project's history is cleared automatically.

The global asset Library,
generation history, and conversation session files are preserved. Snapshot
metadata uses `ohmygame-checkpoint`, `ohmygame-turn-end`, and
`ohmygame-checkpoint-undone` entries in the Pi session. These are the single
record format used by the agent, API, and UI. Undo records optionally carry a
`reapply` map from path to its pre-undo snapshot; an empty map marks a completed
Reapply. Legacy Undo records without this map can reapply only turn paths still
at their before contents, using the earliest recorded pre-undo snapshot. Paths
edited after a legacy Undo cannot be reliably identified and are left alone.

The Diff lists binary and large files, but text preview is limited to UTF-8 files
without NUL bytes and up to 256 KiB per side, with a truncation notice. The limit is enforced while
decompressing stored blobs. Chat diff views render at most 2,000 lines; truncation
does not reduce saved line counts. Immutable previews remain cached when the
workspace changes; only current path states refresh. File Undo still works for
these files.

## Interrupted restoration

The store records the workspace state immediately before mutating files. If a
restore and its rollback cannot finish, it retains an unfinished-operation
marker. The project shows **Recover files** and refuses creative writes and
initializing Canvas and preview reads until recovery completes. Recovery
restores only the recorded pre-operation state and keeps the conversation.

For a conversation restore, the marker remains until the conversation
rewind is persisted. If that fails, the original conversation branch is selected
again and the files roll back inside the same store operation. A failed file
rollback keeps the original recovery target and is reported instead of hidden.

The durable `workspace-restore-notice.txt` beside the checkpoint store is written
before mutation and updated after restoration. It preserves the workspace version
across daemon restarts. Every later model request reads this notice into its
system prompt, so all conversations receive the current workspace context without
appending duplicate messages to their histories.

You can remove a project directly from the project list after undoing or
restoring files.

## Code and verification

- Storage: `src/daemon/checkpoints.ts`, `src/daemon/checkpoint-repository.ts`
  (placement, histories, migration), `src/daemon/checkpoint-content.ts`
  (objects), `src/daemon/checkpoint-objects.ts` (object format),
  `src/daemon/file-clone.ts` and `native/file-clone` (cloning).
- Boundaries and persistence: `src/daemon/agent.ts`, `src/daemon/checkpoint-extension.ts`.
- HTTP coordination and recovery: `src/daemon/project-writes.ts`,
  `src/daemon/checkpoint-routes.ts`, `src/daemon/workspace-notice.ts`.
- UI: `src/renderer/turn-changes.tsx`, `src/renderer/project-shell.tsx`,
  `src/renderer/workspace-version.ts`, and `src/renderer/project-file-history.tsx`
  for clearing the file history, by hand and automatically;
  `src/daemon/file-history-settings.ts` keeps the automatic choice.
- Tests: `test/checkpoints.test.ts` (with the shared store and migration),
  `test/checkpoint-safety.test.ts`, `test/turn-checkpoints.test.ts`,
  `test/checkpoint-routes.test.ts`, `test/checkpoint-references.test.ts`,
  `test/preview-checkpoints.test.ts`, and the canvas storage suites.

The routes under `/projects/:projectId` are:

- `GET checkpoints/history`, and with `?before=<milliseconds>` also what
  clearing before that time would free and the turns that lose their Undo
- `POST checkpoints/history/clear` with `{ before }`

The app setting is `GET /settings/file-history` and `PUT /settings/file-history`
with `{ autoClearDays }`, which is 0, 7, 30, 90 or 365.

- `GET conversations/:conversationId/checkpoints/:checkpointId/changes`
- `GET conversations/:conversationId/checkpoints/:checkpointId/file?path=...`
- `POST conversations/:conversationId/checkpoints/:checkpointId/undo`
- `POST conversations/:conversationId/checkpoints/:checkpointId/reapply`
- `POST conversations/:conversationId/checkpoints/:checkpointId/restore`
- `GET checkpoints/unfinished` and `GET checkpoints/unfinished/changes`
- `POST checkpoints/unfinished/restore`

Undo and Reapply accept `{ conflicts?: "keep" | "overwrite", expected?: string[] }`;
`expected` is required for overwrite. Responses include `changed`, `conflicts`,
`undone` (whether reversible paths remain), and `kept` (turn paths still outside
the before state while Undo remains active). `workspace.undone` and
`workspace.reapplied` update the selected turn without reloading the
conversation. `workspace.restored` carries the new workspace version and changed
paths to every editor; a conversation ID and checkpoint ID additionally identify a
conversation rewind. Unreadable paths are recorded in snapshots and stay outside
Diff and restoration, including descendants and case variants. A malformed or
unreadable recovery record is an error that blocks creative writes.
