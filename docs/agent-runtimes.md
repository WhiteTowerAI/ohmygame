# Agent Runtime integration specification

Native runtimes are optional and disabled by default. This document records
the architecture and the accepted design decisions. The implementation guide is
[coding-agents.md](coding-agents.md); shared types and tests remain the source
of truth for individual protocol fields.

## Decisions and ownership

- A Provider represents a model service, authentication, catalog, and API
  protocol. An Agent Runtime owns an agent loop, native context, permissions,
  and, for external CLIs, a process.
- Pi remains the default Direct Runtime for existing conversations, API
  providers, and local models. Claude Code, Codex, and OpenCode are optional
  Native Runtimes using their own sign-in and model semantics.
- `AgentManager` remains the sole conversation/turn orchestrator. A
  `NativeCodingSession` implements the existing `CodingSession` boundary;
  protocol drivers implement transport and translate events.
- Conversation files, checkpoints, queues, errors, and public
  events retain their existing owners. Do not add a second conversation
  database, run/event store, or execution supervisor.
- The CLI process layer owns spawn, pipes, cancellation, process groups,
  ownership records, and private directory cleanup. Its journal stores process
  identities for orphan recovery, never conversation state.
- Image, video, 3D, canvas, preview, and plugin behavior stays in daemon services.
  Adapters reuse those services through a tool bridge.

```text
Renderer: existing model picker, timeline, approvals, context/usage
  │ HTTP + SSE / RuntimeEvent / ThreadItem
  ▼
AgentManager: turns, queues, checkpoints, errors, cancellation
  ├── existing Pi CodingSession
  └── NativeCodingSession: shared transcript, native context lifecycle
       ├── Claude Code driver: stream-json/control requests
       ├── Codex driver: App Server JSON-RPC
       └── OpenCode driver: local HTTP + SSE
            │
            ├── CLI process ownership and private runtime files
            └── ToolBridge → existing tools, canvas/media/preview, plugin MCP
```

The reverted implementation placed this in `src/daemon/agent-runtimes/`, with
public types in `src/shared/agent-runtimes.ts` and `src/shared/contracts.ts`.
These are module boundaries, not a requirement for a new generic framework. A future SDK may
replace a driver's transport without changing orchestration or persistence.

## Selection, settings, and discovery

Configure CLIs under **Settings → Agents**, next to OhMyGame's own agent, and
choose native models in the existing conversation model picker. Agents is its
own settings section rather than a group in Providers: a provider
supplies models and credentials for every capability, while an agent runs the
conversation with its own install, account, configuration and sandbox. Do not add a competing
runtime selector or runtime-specific conversation settings route.

The existing `ModelRef { provider, id }` identifies both the runtime and its
native model. Runtime provider IDs are `claude-code-cli`, `codex-cli`, and
`opencode-cli`; the suffix avoids collisions with ordinary Pi providers, such
as `opencode`. These are not `ProviderSummary` records and are not inserted
into the Provider language catalog. A separate persisted `runtime` field would
create another source of truth and is unnecessary.

`ConversationAgentSettings.model` retains this shared reference. Pi
`reasoningLevel` keeps its existing enum; native effort/variant values are
stored separately as `nativeReasoningLevel` and validated against that native
model's advertised values. A native model lists no Pi reasoning levels, and
routes that take a default or a new conversation's level accept
`nativeReasoningLevel` for it and reject Pi's `reasoningLevel`. Neither value
is coerced into the other. Preserve stored native effort while discovery is pending,
including when a conversation is reopened after daemon restart.

Fast mode is a native setting too. Discovery marks `AgentModel.fastMode` for a
Codex model that lists the `priority` service tier and a Claude Code model that
reports `supportsFastMode`. `PUT /projects/:id/conversations/:id/fast-mode`
with `{ enabled }` stores it for the conversation's current model (custom entry
`ohmygame-native-fast-mode`, like the native effort entry), replaces the
session and returns the conversation's settings. `ConversationAgentSettings.fastMode` is set while that model still
offers it. Codex then sends `serviceTierForTurn: "priority"` with each turn;
Claude Code starts with `--settings '{"fastMode":true}'`. Off sends nothing, so
the CLI's own setting (such as Codex's `service_tier`) still applies. Another
model starts without fast mode; the picker sets it back on or off as that model
was last used.

The selected conversation model wins. New conversations reuse the project's
recent model selection, then configured defaults/available models. Global
native defaults retain model and effort together. An explicitly different
model does not inherit an incompatible effort. Existing conversations with no
native selection continue through Pi.

`agent-runtimes.json` stores per-runtime `enabled` (default false),
`permissionMode` (one of the agent's own modes, default the one that asks
nothing), optional absolute `binaryPath`, and optional
`defaultModel`. It contains no credentials. Damaged settings fall back to safe
defaults. Earlier files named OhMyGame's own two modes. Version 1 saved
`standard` with any setting, so loading one moves every agent to the mode that
asks nothing; in a later file `standard` becomes the agent's usual mode and
`full` the one that asks nothing. Files are saved as version 2 with the agent's
own mode, which is kept.

| API                                                       | Contract                                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /models`                                             | Pi/API language models and Pi default; unchanged for one-off generation        |
| `GET /models?runtimes=1`                                  | Conversation catalog including enabled native models; reports loading runtimes |
| `GET /models?runtimes=1&background=1`                     | Cached native models with discovery in the background; poll while runtimes are loading |
| `PUT /models/default`                                     | Save the selected default; retain native effort with a native model            |
| `PUT /projects/:p/conversations/:c/model`                 | Change the conversation model and derive its runtime                           |
| `PUT /projects/:p/conversations/:c/reasoning`             | Validate Pi reasoning or native effort for the selected model                  |
| `GET /agent-runtimes`                                     | Discovery/status; `?recheck=1` refreshes probes                                |
| `PATCH /agent-runtimes/:id`                               | Enablement, permissions, executable override                       |
| `POST /agent-runtimes/:id/recheck`                        | Refresh one runtime                                                            |
| `POST /agent-runtimes/:id/login`                          | Return the CLI's login URL or terminal command                                 |
| `POST /projects/:p/conversations/:c/approvals/:requestId` | Answer a pending approval                                                      |

Discovery is lazy; Pi requests do not wait for it. An explicit executable wins.
Otherwise choose the newest installed SemVer among PATH, login-shell PATH,
common install directories, and known bundled copies. Resolve the executable
to an absolute path and deduplicate real paths. On Windows only `.exe` files
are run, since a `.cmd` script needs `cmd.exe` and its quoting; Codex's npm
shim resolves to the native program in its package. Discovery of Claude Code
and plugin ACP agents installed with npm reads their `.cmd` shims
(`agent-runtimes/npm-shim.ts`). A JavaScript entry starts with Node, and a
native target starts directly. Version/probe caches are
bounded, expire failed results, honor Recheck, and discard in-flight catalog
results after configuration changes. Paginated native catalogs must be read
completely. A successful model listing is not proof of account entitlement;
billing/auth sources that cannot be established remain unknown.

The conversation picker shows the saved model while the catalog loads. It
shares catalog results and pending reads for the same account selection and
refreshes them after settings changes or a daemon restart.

## Shared transcript and native context

Every production native session uses a persistent Pi `SessionManager` at the
existing conversation session path. Conversation listing, branch navigation,
Undo, prompt details, errors, and restart recovery depend on it.
An optional interface property for Pi test doubles does not make production
native persistence optional.

Native messages/tool results are display and recovery records in that file.
Adapters must not reconstruct native hidden context or promise lossless replay
into another runtime. Native compaction and terminal approval decisions use
versioned custom entries when ordinary messages do not represent them.
OhMyGame keeps no permission grants: an agent's "always allow" lives in that
agent's own session or settings.

### Account configurations

The runtime settings store owns Claude Code and Codex account names, directory
references and new-chat defaults under `accountProfiles` in `agent-runtimes.json`.
Branch-local `ohmygame-account-profile` entries store `{ version: 1, runtime,
profileId }`. Missing selections mean System default; changing the new-chat
default does not change existing chats.

The service passes `CLAUDE_CONFIG_DIR` or `CODEX_HOME` to login, discovery and
inference for a profile. System default runs without either, so an inherited
value never replaces the CLI's default directory. Explicit Claude profiles omit
ambient OAuth tokens. Managed Codex
homes are created with file-backed credentials; imported homes keep their native
settings. Credentials remain CLI-owned. Each profile records `managed` ownership;
only directories directly inside the runtime's reserved account folder may be
deleted. Removing a profile resets its new-chat default, stops idle sessions and
pending sign-ins, waits for probes to finish, and erases its caches. A managed
directory is signed out with the CLI's logout command in that directory's
environment before it is removed, since Claude keys its macOS Keychain entry to
the directory; failures do not block removal. Imports reject the directory System
default resolves to. Running
sessions refuse removal. Conversation reads resolve deleted IDs to System default
without writing, including after branch restoration; the deleted account's ready
marker no longer matches, so its native session is not resumed.

Caches and quota reports are keyed by runtime and profile. Login invalidates only
that profile; executable changes invalidate the runtime. Warm catalogs bypass
auth probing, and native usage reads never initialize a session. The existing
Codex server key includes environment and staged Skills, so different homes need
no additional process pool. Image-provider and external MCP setup independently
use System default.

Native ready markers include the profile ID, and the account selection writes no
marker of its own. Changing accounts creates a context from the bounded history
handoff; it cannot resume another account's native session. Returning to an
account before any turn on another one resumes that account's session, since its
marker is still the latest. Compacting is refused until the handoff has been
sent, so an empty context is never compacted and then resumed as the chat's. Busy changes are refused, and choosing the current account is a no-op.
When the target account's readable catalog lacks the chat's model, the same
replacement persists a model it offers (the new-chat default first) and the route
returns it. The existing tool policy protects connected
credential directories. Tests cover persistence, directory creation, account
isolation, shared servers within one home and switching without extra probes.
Real sign-in and model turns require acceptance beyond simulated protocol tests.

Native resume metadata is also a session-tree custom entry, not a sidecar:

```ts
interface StoredNativeSession {
  version: 2;
  runtime: AgentRuntimeId;
  state: "active" | "ready" | "invalid";
  sessionId?: string;
  profileId?: string;
  interrupted?: true;
  pendingUserMessageId?: string;
}
```

Only the latest matching `ready` marker on the current branch may resume.
Write `active` before native work and `ready` after successful completion or
when the adapter confirms the native session can continue after a stop or
failure. Unconfirmed cancellations and interrupted writes cannot reuse a
previous ready context.
Invalidate on every rewind/edit/restore, even if the native ID is unchanged, and
after intervening Pi work, incompatible model changes, or legacy metadata.

When the person stops a turn, an adapter may return `resumable` once the CLI
itself has reported that the turn ended, so nothing of it is still running.
Claude Code does this on its terminal `result`, and Codex on the matching
`turn/completed`. The marker is then `ready`
with `interrupted`, and the next message, including after a restart, tells the
agent the previous turn was stopped and may have left a tool partway. The agent
keeps what it knew; a CLI that continues costs less at first but carries a larger
context afterwards than a handoff does. Without that report, or when the bounded
interrupt wait forces the adapter closed, context is rebuilt. OpenCode still
rebuilds after every stop.

Codex also retains its thread after a terminal failed turn or an explicit
`turn/start` rejection. If its app server exits, the next message starts another
server and resumes that thread. A failure before submitting a turn likewise
keeps an existing thread. An ambiguous `turn/start` transport failure, with no
confirmed turn end, still invalidates context. An expired thread receives the
fresh-context retry described below.
If a request is rejected or the server exits before acknowledging a turn, the
ready marker points to the first user message whose receipt was not confirmed.
The next turn sends
those user messages and images along with the new message, even after restart,
without replaying the rest of the conversation or creating a new thread.
Codex buffers turn notifications and tool/approval requests until `turn/start`
returns the turn ID, then accepts only matching thread and turn IDs. Tool
results belong to that turn; late results and terminal events cannot affect
the next one. Manual compaction identifies its turn from `turn/started`.

When context is absent or invalid, start fresh with a deterministic, bounded
handoff: recent visible turns, how a cut-off last turn ended, the tool failures
it ended on, files whose change succeeded apart from the others, proposed
plans, and restore notices. Tool text is labeled as data, and stored text cannot
close the handoff block. Leave out failures the earlier agent went on from and
game state the next agent can look at again; replaying local conversations
showed 98% of recent failures were already behind the agent and half of the
playtest snapshots were older than the latest file change. Exclude private
prompt context and do not make another model call.
An explicitly expired/not-found native resume receives one fresh-context retry,
without appending the user message twice. Other failures remain visible.
Moving back to Pi uses the shared messages; native hidden state is not imported.
Pi receives one attributed handoff before continuing (`replay.ts`, `history.ts`).
It includes the original request if needed, the latest proposed plan, explicit
answers, recorded check outcomes, and a few changed files. Recent CLI replies
remain next to their original requests as attributed quotations, including when
the conversation alternates between CLI agents and Pi. The handoff indexes
older replies by item ID.
Recorded checks include bounded command labels, tool statuses, item IDs and
exit codes when available. A short saved result can travel as a quotation.
Long output stays in history, and the index points to useful omitted
commands, plans, choices and replies. Pi attributes historical results to
the earlier agent and verifies the results of its own tools.

The handoff budget accounts for the selected model window and estimates the
input already in context. It falls back to 12,000 characters without a known
window and is capped at 24,000. A long original request, plan or latest reply
may be excerpted with instructions to recall the rest. Pi builds the handoff
on the first request that needs it and reuses the rendered text on later
full-context requests. It builds again if the source history or selected model
changes, or if the cached text no longer fits the budget. When it shrinks a long
handoff, it uses 2,000-character steps to keep the prompt prefix stable across
small changes in input size. The OpenAI-compatible
Chat Completions and Bedrock transports merge adjacent user messages after
preparing attachments. Their text, images and historical quotations retain
their order.

When a conversation contains CLI history, Pi can search the active branch
before the current request with `recall_history` and read saved chat items by
ID. It can browse earlier turns with `list: true` and an optional turn
number, without a search keyword. Reads page through the original saved
text, including output beyond the chat preview. The tool exposes visible
chat items only. Plans retain their recorded status as proposals until the user's
messages establish what to carry out.

### Chat branches

Chat branching copies the active session path through a completed assistant
message into an independent file using `SessionManager.createBranchedSession`.
It preserves inline images, compaction and settings metadata. The final assistant message makes copied native markers stale; the
new header records the source session, so no additional invalidation or
provenance entries are needed. Both chats use the project's current files.

Live branch points are attached by persisted message identity after `message_end`
through existing item events, without text matching or another history request.
Tests cover exact cutoffs, repeated reply text, image and settings preservation,
source immutability and independent native context. Branching needs no account
configuration feature.

## Checkpoints, queues, and cancellation

Extract/reuse `recordCheckpoint` at the existing Pi checkpoint boundary:
immediately before storing/delivering each user message. Pi keeps its extension;
`NativeCodingSession` calls the same helper. Moving all checkpoint logic into
`AgentManager` is unnecessary if queued deliveries preserve this invariant.
This is a deliberate adjustment to the review's proposed core refactor.

Every queued native message gets its own snapshot before delivery. Native
**Next** messages wait for the active turn, then run FIFO before ordinary
follow-ups. They are not concurrent mid-turn injection. Pi retains its own
steering behavior. The UI must describe the supported queue behavior instead
of claiming steering parity across CLIs.

A CLI idle for ten minutes is stopped and its replacement resumes the ready
native session with the next message, so open conversations do not each keep
a process. A driver that reports work still running apart from its turns
(Codex subagents and background terminals) is kept until that work ends; a
driver that lets go of its thread stops such work first. Codex conversations
with the same executable, environment and staged Skills share one app
server, routed by thread: thread configuration, permission profiles, dynamic
tools and turns are per thread, and Skill roots are the one server-wide
setting. A conversation that leaves interrupts its
own turn and releases the server, which stops with the last. OpenCode keeps
one server per conversation: it registers MCP servers for the whole instance,
so a shared server would offer every conversation the others' OhMyGame tools,
and its configuration is per process. Check abort before spawning and again before delivery. Interrupt waits are
bounded and fall back to stopping the process group. A turn must settle on
spawn failure, close, transport loss, timeout, and cancellation, including
startup races. Ignore late callbacks/results after settlement.

Register children with desktop lifecycle management and persist verified
owner/child process identities for standalone orphan recovery. Reclaim only
verified orphans; preserve other live daemons' processes and directories.
Delete generated configuration and Skills after the child stops. On macOS and
Linux a forced stop also kills the process groups of the child's descendants,
such as Codex background terminals, which run on a PTY in a group of their own.
A graceful stop signals only the child's group so the CLI can end them itself;
the descendants' groups are noted before it, because once the child exits they
belong to init and can no longer be found from it. Cleanup still cannot reclaim
unidentifiable processes, or descendants orphaned before anything stopped them,
for example when the app and daemon die and the CLI dies before them; it is not
an OS-wide process supervisor or resource scheduler.

### User input lifecycle

`NativeTurnSink.requestUserInput` connects native requests to `AgentManager`'s
conversation-scoped pending question map. Multiple requests have independent
identities, abort signals and deadlines. Only the manager resolves answers;
views may submit or hold a request but do not own timers. Codex RPC request IDs
are passed through the server pool so `serverRequest/resolved` cancels the exact
waiter even without a turn ID. Claude control cancellation does the same. Both
drivers cancel outstanding input on process exit and turn completion.

Terminal native questions use version 1 `ohmygame-user-input` custom history
entries; the built-in questionnaire continues to use its tool result. Optional
`multiSelect`, `values`, `blocking`, and automatic-answer metadata extend existing
question records without rewriting old histories. Missing `multiSelect` means a
single selection; missing `blocking` means a blocking request. Unknown history
entries are not rewritten. The internal answer API uses separate `values` for
multiple selections, never a delimiter split of the display string.

Codex receives an explicit collaboration mode on every turn. When resuming an
already live thread returns the preceding plan's read-only profile, the adapter
applies `thread/settings/update` and verifies the resulting profile with another
resume before delivering the next prompt. Failure keeps the permission check
closed. This handles plan-to-execution transitions without treating a successful
cold start as proof of resume behavior.

See [questions during a task](coding-agents.md#questions-during-a-task) for the
user-visible timeout policy and deliberately unsupported input types.

## Runtime transports and compatibility

| Runtime     | Interactive transport and tools                                                        | Real acceptance version |
| ----------- | -------------------------------------------------------------------------------------- | --------------------- |
| Claude Code | Long-lived stream-json stdin/stdout; control requests and MCP tool callbacks           | 2.1.302               |
| Codex       | App Server JSON-RPC; native `dynamicTools`, approval responses, thread/turn lifecycle; subagent threads and background terminals as Codex tasks | 0.172.0 |
| OpenCode    | Private authenticated `serve --stdio`; v2 HTTP API, SSE events, daemon MCP endpoint | 2.1.0 |

Codex tasks come from App Server notifications: `subAgentActivity` and
`collabAgentToolCall` items name subagent threads, which are routed to the
conversation that started them; each subagent thread's own turn events give
its status, and its turn's `rootTurnId` names the conversation's turn it works
for. Background terminals use `thread/backgroundTerminals/list` and
`terminate`, which need the experimental API OhMyGame already enables. Task
snapshots are published at most every 120 ms, or every second when only
output changed, and the event buffer keeps only a conversation's latest one.

These versions record real acceptance, not minimum versions or certification of
all later releases. Discovery checks required protocol capabilities; real drivers
retain their startup checks. OpenCode supports the v2 API generation from 2.1.0
and does not run v1 or assume a future major version has the same contract.
Outside that explicit API boundary, use a version requirement only for a
documented feature that cannot be verified through the protocol; none is
needed now. See [compatibility checks](coding-agents.md#compatibility-and-real-acceptance).
Check required capabilities and refuse unsafe fallbacks. Direct protocols keep
the installed executable. The Claude Agent SDK was evaluated (0.3.302) and not
adopted: its platform package bundles a full Claude Code binary of about
268 MB per platform, it adds three peer dependencies, and each SDK release is
built for one CLI release, while OhMyGame drives whichever supported CLI the
person installed. Reconsider when the SDK can drive an installed CLI across a
version range without its bundled binary; a driver's transport can change
without changing orchestration or persistence.

Claude Code's own permission rules decide what it asks. Work runs in the
Claude Code mode the person chose; `bypassPermissions` is launched with
`--allow-dangerously-skip-permissions` so planning can leave that mode and
return. Auto mode depends on the model: Claude Code starts in default mode, or
refuses to switch (`auto_mode_model`), for a model without it, and the session
continues in default mode. The `PreToolUse` hook only marks a call as running and refuses
`ExitPlanMode` and, while planning, file-changing tools in the project; otherwise it gives no
decision, except `AskUserQuestion`, for which it requests host input even in bypass
mode. Its `can_use_tool` callback goes to the shared questionnaire lifecycle and
returns selections in `updatedInput.answers`, keyed by the original question
text; multi-select answers remain arrays. Skip and cancellation return a denial
without granting permission. Other
`can_use_tool` requests become approval cards carrying Claude's
`permission_suggestions`, which go back as `updatedPermissions` when the person
always allows. Planning runs in Claude's plan mode: Claude writes its own plan
file and proposes the plan with `ExitPlanMode`, whose `plan` the conversation
shows before the call is declined; what Claude would ask about while planning
is refused without asking.
The staged Skills plugin is also a working directory (`--add-dir`), so reading
its files is not a request outside the project. Background tasks and scheduled
prompts are disabled, because their reports would arrive after the turn ends.
Bridge tools are marked always loaded so tool search does not hide them.
Claude Code runs an MCP tool beside others only when it carries
`readOnlyHint`, and otherwise one call at a time, so the media generation
tools are listed with that hint for Claude Code alone. They are not read-only;
the hint is the only switch. Claude's plan mode then lets them through too, so
a planning turn's tool bridge refuses them itself. Discover
models from `initialize` or `list_models` as supported; expose failed/empty
catalogs as diagnostics. The model probe reads the person's user settings
(`--setting-sources user`) as a conversation does, so a key or gateway set
only in the `env` of `~/.claude/settings.json` still lists models. A sole callback path is not a sufficient assumption.

Codex uses the built-in permission profile the person chose: `:workspace` with
its `on-request` approval policy, or `:danger-full-access` with `never`; planning
turns use `:read-only`. It verifies
`activePermissionProfile` before delivering input. Command, file-change and
permission requests become approval cards; always allowing uses the
exec-policy amendment Codex proposes, otherwise its session-wide acceptance or
grant. Planning declines whatever Codex asks. The person's Codex configuration
applies unchanged apart from the recursive OhMyGame connection.

OpenCode must establish the SSE connection before sending a prompt; HTTP calls
have timeouts and stream loss fails/stops the active turn. Permission paths use
the v2 session location and search metadata, not an assumed Git root. Verify child
session ancestry through the API before handling its approval; unrelated
sessions cannot inherit authority. OpenCode keeps the person's permission
rules: a session adds only rules that let it read the staged Skills and, in
its `allow` mode outside planning, a final rule allowing everything. Its requests
become approval cards; always allowing replies `always`, which saves
OpenCode's own patterns. Planning uses its `plan` agent and rejects whatever
it asks.

The first batch uses interactive pipes or HTTP/SSE. A future one-shot plain-text
adapter may use a private `0600` prompt file and close stdin after consumption.
Never apply that lifecycle to JSON-RPC or stream-json, which need later input.
`codex exec --json` and `opencode run --format json` are not the implemented
interactive transports or a permission fallback.

## Tools, plugins, and Skills

Expose one daemon-owned OhMyGame tool surface using `createAgentTools` and the
existing canvas/media/preview services. Proxy active plugin MCP through the
existing plugin adapter, hosted in a model-less Pi session. It does not run a
second model loop. Effective plugin capabilities and project-type rules remain
the source of truth, and plugin credentials stay in the daemon.

Claude uses its control/MCP callbacks, Codex uses dynamic tools, and OpenCode
uses a private loopback MCP endpoint. Any network bridge capability is scoped
to the current turn, permits multiple calls during that turn, and is revoked
permanently on completion, failure, cancellation, or disposal. Rotate it for
every later turn. Pass abort signals to tools and discard late results. Never
reuse the daemon token or write `.mcp.json`/credentials into a workspace.

Stage enabled Skills in a private session directory outside the workspace.
Copy regular files only, omit symbolic links, and require a regular `SKILL.md`.
Each agent reads its staged roots without asking: Claude Code through
`--add-dir`, OpenCode through a session rule, and Codex's profiles already
read them. Running staged scripts follows the agent's own rules.
Remove staged files only after the CLI stops.

A conversation with a built-in coding agent lists OhMyGame's Skills, which are
staged, and then the project's own Skills that this agent reads by itself
(`project-skills.ts`): Claude Code `.claude/skills` and `.claude/commands`,
Codex `.agents/skills` and `.codex/skills`, and OpenCode `.opencode/skills`,
`.opencode/skill`, `.claude/skills` and `.agents/skills`. OpenCode accepts
flat Markdown files at the root of these folders and nested `SKILL.md` files.
The picker can show the frontmatter name and inserts the file or directory ID
that OpenCode uses to load the Skill. A folder another agent reads is not
listed, and a name OhMyGame's Skills already use is not either. An agent from
a plugin lists what Pi finds. The list is read when the session starts, and
read again when the conversation moves to another agent. The composer lists the
project's own first, under "This project".

A message names Skills as `$name`, anywhere and any number; only names the
agent has count. The message stays as written, and each agent gets the named
Skills its own way: Pi a `<skill>` block per Skill before the message (the
block Pi writes for `/skill:`, which takes only one), Codex a `skill` input
item with the staged or project `SKILL.md`, and Claude Code (`ohmygame:<name>`,
the session plugin's names) and OpenCode a first line asking them to load the
Skills with their own tool. Claude Code starts a project Skill itself only
from a `/name` that opens the message's last block, and only one, so the last
project Skill named goes there with the text after it; this also starts one
only the person may start (`disable-model-invocation`). Any other is asked for
by its file. A restored Pi message drops its blocks and shows the `$name`
again.

New plugin capabilities must be expressible as Skills or MCP. Pi extensions are
not portable. Canvas edits go through `canvas_read` and `canvas_edit`; media jobs,
artifacts, retries, defaults, and cancellation reuse their existing handlers.
A native language model is not an image, video, or 3D model.

Codex also has a separate `codex-cli` image provider with the logical model
`codex-image`. It follows the installed CLI's saved sign-in independently of
conversation enablement, without a separate image-capability probe. Image access
and compatibility errors are reported when generating.
`ProviderImages` dispatches it without an HTTP API source; canvas jobs, image
defaults, saving and cancellation use the ordinary media flow.
Each job runs a private ephemeral thread and reads completed images through
the same bounded decoder as native imports. No dynamic media tools are
registered in the image thread, preventing recursive `generate_image` calls.

Codex can also return images from its own built-in image generation. The
adapter imports completed `imageGeneration` items through the same project
generated-asset pipeline as `generate_image`, and records a file
artifact in the conversation. Chat displays that artifact outside the tool
details, including after reopening the conversation; the game Preview still
shows only the running game. Imports finish before turn-end checkpoints are
recorded. Duplicate completion events are imported once per turn, and a failed
generation or import is reported as a failed tool and turn rather than a
successful text-only response. Planning turns do not import generated files.

Inline PNG, JPEG, and WebP results are accepted up to 32 MiB. If Codex returns
only a saved path, it must resolve inside that native thread's
`$CODEX_HOME/generated_images/<threadId>/` directory (or
`$HOME/.codex/generated_images/<threadId>/`). Images are copied into the project;
chat does not depend on the continued existence of Codex's source file. The
adapter does not scan other conversations or download image URLs.

![A Codex-generated image displayed in chat while tool details remain collapsed](assets/codex-image-delivery.webp)

## Permission and configuration boundary

Each coding agent's own permission system decides what it may do and when to
ask. OhMyGame adds no permission rules, sandbox settings or protected-path
checks of its own, as its own Pi agent works without asking. The person picks
one of the agent's own modes (`AGENT_PERMISSION_MODES`), named as the CLI names
them; the default asks nothing:

| Agent       | Modes, from asking most                                                             | Default               |
| ----------- | ----------------------------------------------------------------------------------- | --------------------- |
| Claude Code | `default` (newer CLIs call it `manual`), `acceptEdits`, `auto`, `bypassPermissions` | `bypassPermissions`   |
| Codex       | `:workspace` (`on-request`), `:danger-full-access` (`never`)                        | `:danger-full-access` |
| OpenCode    | `default` (the person's rules), `allow` (a session rule allowing everything)        | `allow`               |

Read-only modes (Claude's `plan`, Codex's `:read-only`) are not offered:
OhMyGame's planning uses them itself. Every mode keeps the person's CLI
configuration, including its permission rules. Planning is read-only in all: each agent uses its read-only mode
(Claude's default mode with file-changing tools refused, Codex's `:read-only`
profile, OpenCode's `plan` agent), and whatever it would ask about while
planning is refused without asking.

Approvals ship with each adapter, with the command, path, access and network
details the agent gives and the agent's own offer not to ask again (`always`:
for its session, or saved in its settings, with its own description of what
that covers). The card offers `allow`, `allow-always` when the agent makes that
offer, and `deny`; `allow-always` goes back to the agent in its own form, and
OhMyGame keeps no grants. Keep terminal outcomes in the timeline; deny pending
requests on stop and allow retry after an HTTP error. Requests stored with the
former `allow-session` decision still display. OhMyGame's own tools need no
approval; the daemon runs them.

Credentials are as protected as each agent's configuration makes them. The CLI
parent processes use their native auth and configuration, and strong
credential confidentiality across all runtimes needs isolated credentials;
that is deferred work.

Build the child environment from an allowlist: PATH, HOME, locale, temp,
proxy/certificate settings, and the runtime's own configuration directories.
Claude may retain its subscription `CLAUDE_CODE_OAUTH_TOKEN`; do not forward
ambient provider API keys, the daemon token, or unrelated `OHMYGAME_*` values.
An explicit environment API-key profile is not implemented. Native stored
provider credentials may still determine billing; display only what is known.

All runtimes inherit the person's CLI configuration. The removed
`isolateUserConfig` setting is ignored on load and no longer persisted or
accepted by the update API. The UI explains inheritance without a toggle.
OhMyGame still supplies tools, project instructions, staged Skills and the
selected permission mode. Active plugins' static instructions are included
before the person's own instructions. Plugin tool gates cover OhMyGame's
bridge tools and individual calls through its MCP adapter; the native CLI's own file/shell tools keep its original permission policy. Claude Code and Codex suppress only the external
`ohmygame-studio` MCP connection to avoid recursion; personal MCP servers and
notification hooks remain enabled. See
[configuration behavior](coding-agents.md#environment-and-isolation) for the
runtime details.

A turn outside a conversation is sealed (`DriverContext.sealed`,
`AgentRuntimeService.run`): the CLI's own tools, MCP servers, hooks, Skills,
commands and configured instructions are left out, OhMyGame's instructions
replace its system prompt, only the given bridge tools remain, and every
permission request is refused without asking. It runs in an empty private
folder, and keeps no native session unless asked to. A plugin ACP agent is
sealed only by its manifest's `sealed` launch; one without it is not offered
outside conversations. Each CLI's flags are in
[sealed turns](coding-agents.md#sealed-turns). `TextModels`
(`src/daemon/text-models.ts`) puts these agents' models beside Pi's for every
answer outside a conversation, Canvas text, ideas, project names and plugins'
models, and answers with Pi or a sealed turn by the model's kind.

OpenCode v2 adds instructions and staged Skills in memory/private files. Its v2
MCP registration disables code mode to preserve tool names and results, and
explicitly connects and verifies the bridge before sending a prompt.

OpenCode supports 2.1.0 or newer in the 2.x API generation. Startup uses the
JSON address announcement and the same v2 server checks as model discovery;
configuration transforms may finish after the server begins listening, so the
check for its `build` and `plan` agents waits briefly before declaring
incompatibility. Its `/model` catalog also loads after it listens, at first
without providers such as `opencode-go`, so discovery re-reads `/provider` and
`/model` until every model's provider is listed and the catalog has stopped
changing (at least 1.5 s, at most 5 s). Each turn applies the session rules its mode needs before the
prompt, replacing the ask-everything rule sessions made before carry. Saved
OpenCode permissions are the person's own and apply. User plugins are trusted
CLI code.
The native session ID is marked `opencode-v2:`; legacy v1 IDs use the existing
expired-session handoff instead of being resumed across protocol generations.

## Events and UI

Map native events into the existing `AgentSessionEvent`, `SessionEntry`,
`ThreadItem`, and `RuntimeEvent` path. Shared contracts are authoritative;
examples include `agent.*`, `item.*`, and `prompt.*`.
Do not introduce a parallel native SSE/event family or untyped metadata bags.
Unknown tool output or measurements remain unknown rather than invented.

Show native model/effort, approvals, compaction, and context usage in the existing
controls. Use native context windows when reported. Account quota windows
(Codex's rate limits, Claude Code's subscription windows) belong to the agent,
not a conversation: they are cached per runtime, persisted, and shown in
Settings → Agents rather than in the composer. Add UI text in both English
and Chinese; prompts sent to agents remain English.

## Scope and release gate

The three adapters have Full integration scope: OhMyGame tools, approval UI,
resume/rebuild, manual/native compaction, queued continuation, usage where
reported, and checkpoint recovery. Full describes implemented scope, not a
promise of identical native features or completed platform acceptance. There
is no generic Basic tier: adding a declarative entry alone cannot run another
CLI.

Fixture coverage, accepted CLI versions, and the live acceptance workflow are
listed in [coding agent acceptance](coding-agents.md#compatibility-and-real-acceptance).
Linux/Windows real CLI acceptance, Electron-specific native lifecycle
acceptance, paid media/game-playtest flows, and universal OS confinement are not
established by those checks. Keep native runtimes opt-in and require real
acceptance on a target platform before advertising it as validated.

Deferred work includes a generic Basic adapter, stronger cross-runtime OS
isolation, explicit API-key environment profiles, and maintenance/migration of
version-specific transports. New runtime support needs a driver plus protocol
and real acceptance tests. CLI wire protocols and capability floors remain
maintained compatibility code.

## Related contracts

- [Agent/session orchestration](../src/daemon/agent.ts)
- [Shared model and runtime events](../src/shared/contracts.ts)
- [Agent tools](../src/daemon/agent-tools.ts)
- [Checkpoint and Undo contract](checkpoints.md)
- [Plugin package contract](plugins.md)
- [Runtime and trust boundary](runtime.md)
- [Contribution checks](../CONTRIBUTING.md#make-and-check-your-change)
