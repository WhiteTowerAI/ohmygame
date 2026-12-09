// The messages between a plugin's page and OhMyGame. The page is in a frame with no origin of its own: it posts
// requests to `parent`, and OhMyGame answers each with the request's id. Pages that use the components
// (`ui/1`) needn't post any themselves.

/** What an entry returns. */
export interface CallResult {
  text: string;
  data?: unknown;
  /** Files the call wrote, as absolute paths. */
  files?: string[];
  /** URLs a person can open. */
  links?: string[];
}

/** How far a running entry has got: what it passed to `host.progress`. */
export interface Progress {
  message?: string;
  fraction?: number;
}

/** A file of the project, read by a page in a project: its MIME type and bytes. Up to 20 MB. */
export interface ProjectFile {
  type: string;
  bytes: ArrayBuffer;
}

/** What the plugin keeps in its store: one value, or (asked without a key) all of them. */
export type StoreResult = { value: unknown } | { values: Record<string, unknown> };

/**
 * What happened, for a page that subscribed. `job.finished`: an entry that changes something finished; its `files`
 * are relative to the project. `chat.finished`: an agent's turn in a chat ended. A page outside a project hears every
 * project's, with `project`.
 */
export type PageEvent =
  | { type: "job.finished"; data: { entry: string; status: "succeeded" | "failed" | "cancelled"; subject?: string; files: string[]; project?: string } }
  | { type: "chat.finished"; data: { chat: string; project?: string } };

export type PageRequest =
  /**
   * Runs one of the plugin's entries, or one its manifest `uses`, by its full name (`<plugin>_<entry>`, `-` as `_`).
   * With `progress: true`, `progress` replies come while it runs.
   */
  | { omg: "call"; id: string | number; entry: string; input?: unknown; progress?: boolean }
  /** Reads a file of the project, by its path there; only on a page in a project. */
  | { omg: "file"; id: string | number; path: string }
  /** Reads the value under `key` (all of them without one), keeps `value` (any JSON) there, or with `remove` takes it out. Up to 1 MB in all. */
  | { omg: "store"; id: string | number; key?: string; value?: unknown; remove?: boolean }
  /** Says what the page shows now, for agents (`omg panels`); no answer. `summary` is a sentence, `state` up to 64 KB of JSON. */
  | { omg: "state"; summary?: string; state?: unknown }
  /** Hears these events from now on, as `event` messages; no answer. An empty list hears none. */
  | { omg: "subscribe"; events: PageEvent["type"][] };

export type PageReply =
  /** A call's CallResult, a file's ProjectFile, or the store's StoreResult. */
  | { omg: "result"; id: string | number; result: CallResult | ProjectFile | StoreResult }
  | { omg: "progress"; id: string | number; progress: Progress }
  /** Also the answer to a request this OhMyGame doesn't know: a newer one may. */
  | { omg: "error"; id: string | number; message: string }
  /** Something the page subscribed to happened. */
  | ({ omg: "event" } & PageEvent);
