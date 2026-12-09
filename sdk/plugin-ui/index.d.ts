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

export type PageRequest =
  /**
   * Runs one of the plugin's entries, or one its manifest `uses`, by its full name (`<plugin>_<entry>`, `-` as `_`).
   * With `progress: true`, `progress` replies come while it runs.
   */
  | { omg: "call"; id: string | number; entry: string; input?: unknown; progress?: boolean }
  /** Reads a file of the project, by its path there; only on a page in a project. */
  | { omg: "file"; id: string | number; path: string };

export type PageReply =
  /** A call's CallResult, or a file's ProjectFile. */
  | { omg: "result"; id: string | number; result: CallResult | ProjectFile }
  | { omg: "progress"; id: string | number; progress: Progress }
  /** Also the answer to a request this OhMyGame doesn't know: a newer one may. */
  | { omg: "error"; id: string | number; message: string };
