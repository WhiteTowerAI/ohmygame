// What OhMyGame's page components (@ohmygame/plugin-ui, ui/1) import as their host bridge, put in its place when the
// web UI bundles them for a plugin's page (vite.config.ts). OhMyGame's pages talk to it with `{ omg: "call" }` messages
// (pages/plugin-panel.tsx), so `<omg-command-button command="<entry>">` runs one of the plugin's entries, or one its
// manifest uses, and shows its progress (`host.on("progress")`, then `command.run`); and with `{ omg: "file" }` ones, so
// `<omg-image file="<path>">` shows a picture of the project.
type Watcher = (progress: { command: string; message?: string; fraction?: number }) => void;
let asked = 0;
const waiting = new Map<string, { command?: string; watcher?: Watcher; resolve(value: unknown): void; reject(error: Error): void }>();
// A command button listens for progress, then runs its command: the next run is that listener's alone, so two buttons
// running the same entry each hear their own.
let listening: Watcher | undefined;
const watchers = new Set<Watcher>();

addEventListener("message", (event: MessageEvent) => {
  const reply = event.data as { omg?: string; id?: unknown; result?: unknown; message?: string; progress?: { message?: string; fraction?: number } };
  if (event.source !== parent || typeof reply?.id !== "string") return;
  const done = waiting.get(reply.id);
  if (!done) return;
  if (reply.omg === "progress") {
    if (done.command && done.watcher && watchers.has(done.watcher)) done.watcher({ command: done.command, ...reply.progress });
    return;
  }
  waiting.delete(reply.id);
  if (reply.omg === "result") done.resolve(reply.result);
  else done.reject(new Error(reply.message ?? "The call failed"));
});

/** Asks the page that holds this one; ids of its own, so the page's own requests don't mix with them. */
const ask = (omg: string, body: Record<string, unknown>, watcher?: Watcher) =>
  new Promise<unknown>((resolve, reject) => {
    const id = `omg-ui-${++asked}`;
    waiting.set(id, { ...(typeof body.entry === "string" ? { command: body.entry } : {}), ...(watcher ? { watcher } : {}), resolve, reject });
    parent.postMessage({ omg, id, ...body }, "*");
  });

const missing = (what: string) => Promise.reject(new Error(`${what} isn't available to plugin pages in OhMyGame`));

const host = {
  request(method: string, params?: { command?: string; input?: unknown }) {
    if (method === "command.run" && typeof params?.command === "string") {
      const watcher = listening;
      listening = undefined;
      return ask("call", { entry: params.command, input: params.input ?? {}, ...(watcher ? { progress: true } : {}) }, watcher);
    }
    return missing(method);
  },
  /** "progress": what the command the caller runs next says while it runs. */
  on(event: string, listener: Watcher) {
    if (event !== "progress") return () => {};
    listening = listener;
    watchers.add(listener);
    return () => {
      watchers.delete(listener);
      if (listening === listener) listening = undefined;
    };
  },
  files: {
    /** An address for a file of the project, in this page's own origin; the caller releases it. */
    async url(file: string) {
      const { type, bytes } = (await ask("file", { path: file })) as { type: string; bytes: ArrayBuffer };
      return URL.createObjectURL(new Blob([bytes], { type }));
    },
  },
};

export function connect() {
  return Promise.resolve(host);
}
