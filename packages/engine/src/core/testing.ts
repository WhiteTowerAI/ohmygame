import { setTimeout as sleep } from "node:timers/promises";
import v8 from "node:v8";
import vm from "node:vm";
import { Type } from "typebox";
import { defineEntry, type Entry } from "./entry.ts";
import { EngineError } from "./errors.ts";
import type { EventLog } from "./events.ts";

/** Entries that exercise the protocol in tests; registered only with `OMG_TEST_ENTRIES=1`. */
export function testEntries(events: EventLog): Entry[] {
  return [
    defineEntry({
      name: "test_echo",
      command: ["test", "echo"],
      summary: "Echo the input back",
      risk: "read",
      scope: "global",
      positional: ["message"],
      input: Type.Object({
        message: Type.String({ minLength: 1, description: "What to echo" }),
        times: Type.Integer({ minimum: 1, maximum: 5, default: 1, description: "How many times" }),
        ratio: Type.Optional(Type.Number({ description: "Any number" })),
        loud: Type.Optional(Type.Boolean({ description: "Upper-case the message" })),
        tone: Type.Optional(Type.Union([Type.Literal("calm"), Type.Literal("happy")], { description: "How to say it" })),
        tags: Type.Optional(Type.Array(Type.String(), { description: "Labels to attach" })),
        options: Type.Optional(Type.Object({ prefix: Type.String() }, { description: "Nested settings" })),
      }),
      async run(input, context) {
        const message = `${input.options?.prefix ?? ""}${input.loud ? input.message.toUpperCase() : input.message}`;
        return { text: Array.from({ length: input.times }, () => message).join("\n"), data: { input, cwd: context.cwd ?? null } };
      },
    }),
    defineEntry({
      name: "test_slow",
      command: ["test", "slow"],
      summary: "Take a while, reporting progress",
      risk: "paid",
      scope: "global",
      positional: ["ms"],
      input: Type.Object({
        ms: Type.Integer({ minimum: 0, maximum: 60_000, description: "How long to take" }),
        prompt: Type.Optional(Type.Boolean({ description: "Mark progress updates as user-action prompts" })),
      }),
      // A paid entry that can say what it runs on, as generations do; 0 ms is free, 404 names no model there is.
      async cost(input) {
        if (input.ms === 404) throw new EngineError("not_found", "No test model 404.");
        return { model: "Test model", free: input.ms === 0 };
      },
      async run(input, context) {
        const steps = 4;
        for (let step = 1; step <= steps; step++) {
          await sleep(input.ms / steps, undefined, { signal: context.signal });
          context.progress(`Step ${step} of ${steps}`, input.prompt ? { fraction: step / steps, prompt: true } : step / steps);
        }
        return { text: `Done after ${input.ms} ms`, data: { ms: input.ms } };
      },
    }),
    defineEntry({
      name: "test_publish",
      command: ["test", "publish"],
      summary: "Pretend to publish something",
      risk: "public",
      scope: "global",
      positional: ["title"],
      input: Type.Object({ title: Type.String({ minLength: 1, description: "Its title" }) }),
      async preview(input) {
        return { text: `Would publish “${input.title}” publicly.`, data: { title: input.title } };
      },
      async run(input) {
        return { text: `Published “${input.title}”.`, links: ["https://example.invalid/games/test"] };
      },
    }),
    defineEntry({
      name: "test_vitals",
      command: ["test", "vitals"],
      summary: "The engine's memory after a full garbage collection, and its live handles and timers by kind",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run() {
        v8.setFlagsFromString("--expose-gc");
        (vm.runInNewContext("gc") as () => void)();
        const memory = process.memoryUsage();
        const resources: Record<string, number> = {};
        for (const kind of process.getActiveResourcesInfo()) resources[kind] = (resources[kind] ?? 0) + 1;
        const mb = (bytes: number) => Math.round(bytes / 1024 / 102.4) / 10;
        return {
          text: `heap ${mb(memory.heapUsed)} MB, rss ${mb(memory.rss)} MB, ${Object.entries(resources).map(([kind, count]) => `${kind} ${count}`).join(", ")}`,
          data: { pid: process.pid, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, malloced: v8.getHeapStatistics().malloced_memory, rss: memory.rss, external: memory.external, arrayBuffers: memory.arrayBuffers, resources },
        };
      },
    }),
    defineEntry({
      name: "test_drop_events",
      command: ["test", "drop-events"],
      summary: "End every open event stream, as a dropped network does",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run() {
        const count = events.drop();
        return { text: `Ended ${count} event stream${count === 1 ? "" : "s"}.`, data: { count } };
      },
    }),
    defineEntry({
      name: "test_fail",
      command: ["test", "fail"],
      summary: "Fail with a given error code",
      risk: "read",
      scope: "global",
      positional: ["code"],
      input: Type.Object({
        code: Type.Union([Type.Literal("auth_required"), Type.Literal("failed"), Type.Literal("unavailable"), Type.Literal("conflict")]),
      }),
      async run(input) {
        throw new EngineError(input.code, `Failing with ${input.code} on purpose`, input.code === "auth_required" ? { next: "omg account login" } : {});
      },
    }),
  ];
}
