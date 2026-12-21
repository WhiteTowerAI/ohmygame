// What the person chose in the pages on this computer (language, appearance, the sidebar, panel layouts, Settings'
// choices), kept in the home rather than in the browser: the browser keeps them for one address, so a new port, a
// cleared browser or another window lost them. The engine doesn't read them; the pages name and shape them. Only the
// pages use them, so they are GET and PUT /v1/ui (server.ts) rather than entries: no command, no tool.
import path from "node:path";
import { EngineError } from "./errors.ts";
import { readStored, refuseUnreadable, stringsOf, writeStored } from "./stored.ts";

const MAX_VALUE = 256 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024;

export class UiChoices {
  readonly #file: string;

  constructor(home: string) {
    this.#file = path.join(home, "ui.json");
  }

  #read() {
    return readStored(this.#file, {} as Record<string, string>, ({ version, values }) =>
      version === 1 && values && typeof values === "object" && !Array.isArray(values) ? stringsOf(values as Record<string, unknown>) : undefined,
    );
  }

  all(): Record<string, string> {
    return this.#read().value;
  }

  /** Returns all choices along with whether `ui.json` was unreadable or from a newer schema version. */
  snapshot(): { values: Record<string, string>; unreadable?: true } {
    const stored = this.#read();
    return stored.unreadable ? { values: stored.value, unreadable: true } : { values: stored.value };
  }

  /** Sets each value given (`{ [name]: text }`) and removes each null; optional `ifValues` enforces optimistic concurrency. */
  change(values: unknown, ifValues?: unknown): Record<string, string | null> {
    const given = values && typeof values === "object" && !Array.isArray(values) ? Object.entries(values) : [];
    if (!given.length || given.length > 500) throw new EngineError("invalid_input", "values names 1 to 500 choices");
    for (const [key, value] of given) {
      if (!key || key.length > 500 || key === "__proto__" || [...key].some((character) => character.charCodeAt(0) < 32)) throw new EngineError("invalid_input", "A choice's name is 1 to 500 characters, none of them control characters.");
      if (value !== null && (typeof value !== "string" || value.length > MAX_VALUE)) throw new EngineError("invalid_input", `A choice is text of at most ${MAX_VALUE / 1024} KB, or null to remove it.`);
    }
    let expected: [string, string | null][] = [];
    if (ifValues !== undefined) {
      if (!ifValues || typeof ifValues !== "object" || Array.isArray(ifValues)) {
        throw new EngineError("invalid_input", "ifValues must be an object mapping choice names to expected text or null.");
      }
      expected = Object.entries(ifValues) as [string, string | null][];
      if (!expected.length || expected.length > 500) throw new EngineError("invalid_input", "ifValues names 1 to 500 choices");
      for (const [key, value] of expected) {
        if (!key || key.length > 500 || key === "__proto__" || [...key].some((character) => character.charCodeAt(0) < 32)) throw new EngineError("invalid_input", "A choice's name is 1 to 500 characters, none of them control characters.");
        if (value !== null && (typeof value !== "string" || value.length > MAX_VALUE)) throw new EngineError("invalid_input", `ifValues expects text of at most ${MAX_VALUE / 1024} KB, or null.`);
      }
    }
    const stored = this.#read();
    refuseUnreadable(stored, "ui.json");
    for (const [key, want] of expected) {
      const actual = Object.hasOwn(stored.value, key) ? stored.value[key]! : null;
      if (actual !== want) throw new EngineError("conflict", `Choice "${key}" changed.`, { reason: "choice_conflict" });
    }
    const next = { ...stored.value };
    const changed: Record<string, string | null> = {};
    for (const [key, value] of given as [string, string | null][]) {
      if (value === null ? !Object.hasOwn(next, key) : next[key] === value) continue;
      if (value === null) delete next[key];
      else next[key] = value;
      changed[key] = value;
    }
    if (!Object.keys(changed).length) return changed;
    if (JSON.stringify(next).length > MAX_TOTAL) throw new EngineError("invalid_input", `The pages' choices come to more than ${MAX_TOTAL / 1024 / 1024} MB; remove some first.`);
    writeStored(this.#file, { version: 1, values: next });
    return changed;
  }
}
