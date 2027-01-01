// The messages between a plugin's page and OhMyGame. The page is in a frame with no origin of its own: it posts
// requests to `parent`, and OhMyGame answers each with the request's id. Pages that load `/_ohmygame/ui/1/index.js`
// get `window.omg` (`OmgBridge`), which wraps these messages, cross-iframe dragging, and context menus.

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

/** An asset or reference item a page attaches or drags into the project's chat composer or canvas. */
export interface PageDropItem {
  /** Filename or display name, e.g. `"red-dragon-42@4x.png"` or `"Low Poly Tree"`. */
  name: string;
  /** Image data URL (`data:image/...;base64,...`) to attach as a picture file. */
  imageUrl?: string;
  /** Optional text inserted into the chat box (e.g. a model reference or project path). */
  text?: string;
}

/** An item in a viewport-clamped context menu opened with `omg.menu(...)`. */
export interface ContextMenuItem {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  run?: () => void;
}

/**
 * What happened, for a page that subscribed. `job.finished`: an entry that changes something finished; its `files`
 * are relative to the project. `chat.finished`: an agent's turn in a chat ended. `process.changed`: one of this
 * plugin's managed background processes (`host.process`) started or exited. `secret.changed`: one of this plugin's
 * declared secrets was configured or cleared (booleans only, never raw values). A page outside a project hears every
 * project's, with `project`.
 */
export type PageEvent =
  | { type: "job.finished"; data: { entry: string; status: "succeeded" | "failed" | "cancelled"; subject?: string; files: string[]; project?: string } }
  | { type: "chat.finished"; data: { chat: string; project?: string } }
  | { type: "process.changed"; data: { id: string; program: string; status: "running" | "exited"; pid?: number; exitCode?: number | null; signal?: string | null; stopped?: boolean; project?: string } }
  | { type: "secret.changed"; data: { key: string; configured: boolean } };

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
  /** Attaches an asset or prompt reference item to the project's chat composer. */
  | { omg: "attach"; id: string | number; item: PageDropItem }
  /** Copies text or an image data URL to the system clipboard. */
  | { omg: "copy"; id: string | number; text?: string; imageUrl?: string }
  /** Asks the host to open an external `https://` (or local loopback `http://`) URL in the browser after user confirmation. */
  | { omg: "open-url"; id: string | number; url: string }
  /** Navigates to another declared page of this plugin (`page`), or opens this plugin's native Settings view when `page` is omitted. */
  | { omg: "open-page"; id: string | number; page?: string }
  /** Says what the page shows now, for agents (`omg panels`); no answer. `summary` is a sentence, `state` up to 64 KB of JSON. */
  | { omg: "state"; summary?: string; state?: unknown }
  /** Hears these events from now on, as `event` messages; no answer. An empty list hears none. */
  | { omg: "subscribe"; events: PageEvent["type"][] }
  /** Cross-iframe pointer-capture drag gestures (wrapped by `omg.drag`). */
  | { omg: "drag-start"; item: PageDropItem; x: number; y: number }
  | { omg: "drag-move"; x: number; y: number }
  | { omg: "drag-end"; x?: number; y?: number; cancelled?: boolean };

export type PageReply =
  /** A call's CallResult, a file's ProjectFile, the store's StoreResult, or `{ ok: true }` for `attach`/`copy`/`open-url`/`open-page`. */
  | { omg: "result"; id: string | number; result: CallResult | ProjectFile | StoreResult | { ok: true } }
  | { omg: "progress"; id: string | number; progress: Progress }
  /** Also the answer to a request this OhMyGame doesn't know: a newer one may. */
  | { omg: "error"; id: string | number; message: string }
  /** Something the page subscribed to happened. */
  | ({ omg: "event" } & PageEvent);

/** Options for `omg.toast(message, options)`. */
export interface OmgToastOptions {
  tone?: "neutral" | "info" | "good" | "warning" | "bad";
  /** Display duration in milliseconds (clamped to 800–10000; default 2400). */
  duration?: number;
}

/** Options for `omg.confirm(options)` (iframe-local confirmation dialog). */
export interface OmgConfirmOptions {
  heading: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Styles the confirm button as danger and focuses Cancel by default. */
  danger?: boolean;
}

/** The runtime host bridge exposed on `window.omg` when loading `<script type="module" src="/_ohmygame/ui/1/index.js"></script>`. */
export interface OmgBridge {
  call<T = CallResult>(entry: string, input?: unknown, options?: ((progress: Progress) => void) | { onProgress?: (progress: Progress) => void }): Promise<T>;
  file(path: string): Promise<ProjectFile>;
  fileUrl(path: string): Promise<string>;
  store: {
    get<T = unknown>(key: string): Promise<T | null | undefined>;
    get(): Promise<Record<string, unknown>>;
    set<T = unknown>(key: string, value: T): Promise<T>;
    remove(key: string): Promise<void>;
  };
  state(summary?: string, state?: unknown): void;
  subscribe(events: PageEvent["type"][], handler: (event: PageEvent) => void): () => void;
  attach(item: PageDropItem): Promise<{ ok: true }>;
  copy(payload: string | { text?: string; imageUrl?: string }): Promise<{ ok: true }>;
  openUrl(url: string): Promise<{ ok: true }>;
  openPage(pageId: string): Promise<{ ok: true }>;
  openSettings(): Promise<{ ok: true }>;
  drag(element: HTMLElement, source: (() => PageDropItem | null | undefined) | PageDropItem): () => void;
  menu(event: MouseEvent, items: ContextMenuItem[]): void;
  menu(x: number, y: number, items: ContextMenuItem[]): void;
  toast(message: string, options?: OmgToastOptions): void;
  confirm(options: OmgConfirmOptions): Promise<boolean>;
  closeMenu(): void;
}
