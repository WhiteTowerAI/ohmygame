// How the components talk to OhMyGame: the page is in a frame, and OhMyGame answers its messages (the plugin guide's
// "页面"). `<omg-command-button>` runs an entry with `{ omg: "call" }`, asking for its progress, and `<omg-image file>`
// reads a project file with `{ omg: "file" }`. Ids of their own, so a page's own requests don't mix with them.

/** @typedef {(progress: { command: string; message?: string; fraction?: number }) => void} Watcher */

let asked = 0;
/** @type {Map<string, { command?: string; watcher?: Watcher; resolve(value: unknown): void; reject(error: Error): void }>} */
const waiting = new Map();
// A command button listens for progress, then runs its command: the next run is that listener's alone, so two buttons
// running the same entry each hear their own.
/** @type {Watcher | undefined} */
let listening;
/** @type {Set<Watcher>} */
const watchers = new Set();

addEventListener("message", (event) => {
  const reply = event.data;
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

/**
 * @param {string} omg
 * @param {Record<string, unknown>} body
 * @param {Watcher} [watcher]
 */
const ask = (omg, body, watcher) =>
  new Promise((resolve, reject) => {
    const id = `omg-ui-${++asked}`;
    waiting.set(id, { ...(typeof body.entry === "string" ? { command: body.entry } : {}), ...(watcher ? { watcher } : {}), resolve, reject });
    parent.postMessage({ omg, id, ...body }, "*");
  });

export const host = {
  /**
   * Runs an entry (its full name) with `input`; with a listener just added by `on("progress")`, that listener hears it.
   * @param {string} command
   * @param {unknown} [input]
   */
  run(command, input = {}) {
    const watcher = listening;
    listening = undefined;
    return ask("call", { entry: command, input, ...(watcher ? { progress: true } : {}) }, watcher);
  },
  /**
   * What the command run next says while it runs; returns a function that stops listening.
   * @param {"progress"} event
   * @param {Watcher} listener
   */
  on(event, listener) {
    if (event !== "progress") return () => {};
    listening = listener;
    watchers.add(listener);
    return () => {
      watchers.delete(listener);
      if (listening === listener) listening = undefined;
    };
  },
  files: {
    /**
     * An address for a file of the project, in this page's own origin; the caller releases it.
     * @param {string} file
     */
    async url(file) {
      const { type, bytes } = /** @type {{ type: string; bytes: ArrayBuffer }} */ (await ask("file", { path: file }));
      return URL.createObjectURL(new Blob([bytes], { type }));
    },
  },
};
