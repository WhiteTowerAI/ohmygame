// What OhMyGame's page components (@ohmygame/plugin-ui, ui/1) import as their host bridge, put in its place when the
// web UI bundles them for a plugin's page (vite.config.ts). Next's pages talk to it with `{ omg: "call" }` messages
// (pages/plugin-panel.tsx), so `<omg-command-button command="<entry>">` runs one of the plugin's entries, or one its
// manifest uses; what else the old bridge did (the project's files, progress) isn't here, and says so.
let asked = 0;
const waiting = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();

addEventListener("message", (event: MessageEvent) => {
  const reply = event.data as { omg?: string; id?: unknown; result?: unknown; message?: string };
  if (event.source !== parent || typeof reply?.id !== "string") return;
  const done = waiting.get(reply.id);
  if (!done) return;
  waiting.delete(reply.id);
  if (reply.omg === "result") done.resolve(reply.result);
  else done.reject(new Error(reply.message ?? "The call failed"));
});

/** Runs an entry through the page that holds this one; ids of its own, so the page's own calls don't mix with them. */
const call = (entry: string, input: unknown) =>
  new Promise((resolve, reject) => {
    const id = `omg-ui-${++asked}`;
    waiting.set(id, { resolve, reject });
    parent.postMessage({ omg: "call", id, entry, input }, "*");
  });

const missing = (what: string) => Promise.reject(new Error(`${what} isn't available to plugin pages in OhMyGame Next`));

const host = {
  request(method: string, params?: { command?: string; input?: unknown }) {
    if (method === "command.run" && typeof params?.command === "string") return call(params.command, params.input ?? {});
    return missing(method);
  },
  on() {
    return () => {};
  },
  files: { url: () => missing("Reading the project's files") },
};

export function connect() {
  return Promise.resolve(host);
}
