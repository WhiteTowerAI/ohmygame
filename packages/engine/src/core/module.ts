import type { JobOwner, Jobs, ProgressReporter } from "./jobs.ts";
import type { EntryCatalog } from "./catalog.ts";
import type { CallResult, ChatStatusEvent, EngineEvent, EntryDescriptor, EventType, JobState } from "@omg/protocol";
import type { Config } from "./config.ts";
import type { AccountAccess } from "../account/module.ts";
import type { LanAccess } from "../lan/module.ts";
import type { PluginInventory } from "../plugins/inventory.ts";
import type { AskInChat, PageCalls } from "./consent.ts";
import type { RouteHandler } from "./server.ts";

/** Resolves an owner catalog scope key (e.g. canonical Plugin Studio root) for a caller working folder, optionally waking dormant Studio plugins. */
export type ScopeResolver = (cwd: string | undefined, options?: { wake?: boolean; entryName?: string }) => Promise<string | undefined>;

/** One line of `omg doctor`: something this computer has or lacks, and how to fix it. */
export interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  /** What to do about it, in words. */
  fix?: string;
  /** Commands that fix it, to copy; `label` says which, when there are several. */
  commands?: { label?: string; command: string }[];
  /** Which sentence `detail` is (and `fix`, when the check has one), with its parts: a page words it in its own language. */
  code?: string;
  values?: Record<string, string>;
}

/** What a module gets from the engine it extends. */
export interface ModuleContext {
  home: string;
  /** The installed OhMyGame's version; undefined when the engine runs from source, which is newer than any release. */
  release?: string;
  catalog: EntryCatalog;
  config: Config;
  /** Goes to the engine's log. */
  log(message: string): void;
  /** Marks entries still loading; `GET /v1/catalog?settle=ms` waits for them. */
  loading(work: Promise<unknown>): void;
  /** Puts an event on the stream every frontend follows. */
  publish(type: EventType, data: unknown): void;
  /** Hears every event put on that stream. */
  subscribe(listener: (event: EngineEvent) => void): void;
  /** Current engine event-stream cursor (`boot` + latest published event id), for snapshot-vs-SSE reconciliation. */
  eventCursor?(): { boot: string; latest: number };
  /** Counts as use, so the engine doesn't stop for being idle (e.g. a preview being played). */
  activity(): void;
  /**
   * Runs work the engine starts by itself as a job, as a call is: listed, cancellable, keeping the engine up, and
   * waited for by an update. Throws while the engine takes no new work (an update is being put in place).
   */
  job(
    entry: string,
    about: { cwd?: string; subject?: string },
    work: (signal: AbortSignal, progress: ProgressReporter, id: string) => Promise<CallResult>,
    options?: { owner?: JobOwner },
  ): { state: JobState; settled: Promise<void> };
  /** Hears every call as it starts (after its input is checked), with the caller's folder. */
  onCall(listener: (entry: EntryDescriptor, cwd: string | undefined) => void): void;
  /** Adds a `GET /v1/<name>` route, signed in like the rest. Part of the protocol: document it. */
  route(name: string, handler: RouteHandler): void;
  /**
   * Adds `GET /<name>/…`, which needs no sign-in: files a sandboxed frame loads (it can't send the session's cookie),
   * so the path must hold a secret only the engine's pages are told, and the files must be fine for any page to read.
   */
  files(name: string, handler: RouteHandler): void;
  /** Answers paid and public calls made from a chat (the chat module). */
  askInChat(handler: AskInChat): void;
  chatJob: Jobs["forChat"];
  /** Read-only lookup of a job's current status in this engine (`undefined` when unknown or pruned). */
  jobStatus(id: string): JobState["status"] | undefined;
  /** Receives files produced by jobs started from a chat as soon as each job completes (the chat module). */
  onChatFiles(handler: (chat: string, cwd: string | undefined, files: string[]) => void): void;
  /** Keeps the rules for calls from plugin pages (the plugins module). */
  pageCalls(rules: PageCalls): void;
  /** Registers an owner-scoped catalog resolver (used by the plugins module for Studio-only dev plugins). */
  scopeResolver(resolver: ScopeResolver): void;
  /** Asks the person in a chat, as for an agent's paid call there (`consent.ts`); false when no chat module answers. */
  ask: AskInChat;
  /** The local network listener, for serving paired devices too. */
  lan: LanAccess;
  /** The signed-in account, for calling the cloud. */
  account: AccountAccess;
  /** Shared read-only inventory of installed plugins, offline seeds, compatibility, and declared ACP agents. */
  plugins: PluginInventory;
  /** Adds checks to `omg doctor`, run each time it is asked. */
  check(source: () => Check[] | Promise<Check[]>): void;
  /**
   * Called before a project's folder is renamed (`options.moving` true) or the project forgotten: let go of what this
   * module holds for it (a preview server, an idle agent), or return why it can't now ("an agent is working in it").
   * An optional `check` runs across all modules before any teardown starts so a conflict never disrupts in-flight work;
   * `moved` runs once `renameFolder` finishes, before `project_rename` returns or emits `project.renamed`.
   */
  onRelease(
    holder: (root: string, options?: { moving?: boolean }) => Promise<string | undefined> | string | undefined,
    options?: {
      check?: (root: string) => Promise<string | undefined> | string | undefined;
      moved?: (from: string, to: string) => Promise<void> | void;
    },
  ): void;
  /** Asks every module to let go of the project; a conflict error says why one can't. */
  releaseProject(root: string, options?: { moving?: boolean }): Promise<void>;
  /** Tells every module that registered `moved` on `onRelease` that a project folder moved from `from` to `to`. */
  projectMoved(from: string, to: string): Promise<void>;
}

/** A part of the engine that adds entries and may own processes, such as plugins. */
/** `closing` runs as the engine starts to close, before its running jobs are cancelled. */
export type EngineModule = (context: ModuleContext) => {
  closing?(): void;
  stop(): Promise<void>;
  activeProcesses?(): number;
  activeChats?(): ChatStatusEvent[];
};
