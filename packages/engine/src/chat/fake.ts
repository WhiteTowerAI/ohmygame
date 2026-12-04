// A scripted stand-in for a coding agent, for tests (`OMG_TEST_ENTRIES=1` adds it as agent `fake`). What it does
// depends on words in the message:
//   tool   runs a pretend tool call
//   ask    asks for a yes before going on, and says what it got
//   slow   writes a line every 20 ms, up to 500, until stopped
//   crash  quits mid-turn
// Anything else: it replies "You said: <message>". A resumed session says so in its first reply.
import type { AgentDriver } from "./driver.ts";

let sessions = 0;

export const fakeDriver: AgentDriver = {
  title: "Fake agent",
  start(options, sink) {
    const session = options.resume ?? `fake-${++sessions}`;
    let resumed = Boolean(options.resume);
    let turn = 0;
    let stopped = false;
    let closed = false;
    sink.session(session);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    async function run(text: string): Promise<void> {
      const id = `t${++turn}`;
      stopped = false;
      if (resumed) {
        sink.text(`${id}-resumed`, `Resumed ${session}.`);
        resumed = false;
      }
      if (text.includes("crash")) {
        closed = true;
        sink.exited("The fake agent crashed.");
        return;
      }
      if (text.includes("tool")) {
        sink.tool(`${id}-tool`, "Ran omg status", "running");
        await pause(10);
        sink.tool(`${id}-tool`, "Ran omg status", "done", "engine running");
      }
      if (text.includes("ask")) {
        const answer = await sink.confirm({ title: "Write notes.txt", detail: "notes.txt in the project", always: true });
        if (stopped) return sink.ended({ stopped: true });
        sink.text(`${id}-answer`, `Got ${answer}.`);
      }
      if (text.includes("slow")) {
        for (let line = 1; line <= 500 && !stopped && !closed; line++) {
          sink.text(id, `${line}\n`);
          await pause(20);
        }
        return sink.ended(stopped ? { stopped: true } : {});
      }
      sink.text(id, "You said: ");
      sink.text(id, text);
      sink.ended({});
    }

    return {
      send: (text) => void run(text),
      stop: () => {
        stopped = true;
      },
      close: async () => {
        closed = true;
        stopped = true;
      },
    };
  },
};
