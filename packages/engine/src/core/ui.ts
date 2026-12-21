// What the person chose in the pages on this computer (language, appearance, the sidebar, panel layouts, Settings'
// choices), kept in the home rather than in the browser: the browser keeps them for one address, so a new port, a
// cleared browser or another window lost them. The engine doesn't read them; the pages name and shape them. Only the
// pages use them, so they are GET and PUT /v1/ui (server.ts) rather than entries: no command, no tool.
import path from "node:path";
import { EngineError } from "./errors.ts";
import { keyedLock, readStored, readStoredAsync, refuseUnreadable, stringsOf, writeStoredAsync } from "./stored.ts";

const MAX_VALUE = 256 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024;

export class UiChoices {
  readonly #file: string;
  readonly #serialize = keyedLock();

  constructor(home: string) {
    this.#file = path.join(home, "ui.json");
  }

  #check = ({ version, values }: Record<string, unknown>) =>
    version === 1 && values && typeof values === "object" && !Array.isArray(values) ? stringsOf(values as Record<string, unknown>) : undefined;

  #read() {
    return readStored(this.#file, {} as Record<string, string>, this.#check);
  }

  all(): Record<string, string> {
    return this.#read().value;
  }

  /** Waits for any in-flight `ui.json` writes to settle before engine shutdown releases its lock. */
  async drain(): Promise<void> {
    await this.#serialize(this.#file, async () => {});
  }

  /** Sets each value given (`{ [name]: text }`) and removes each null; gives what changed. */
  async change(values: unknown): Promise<Record<string, string | null>> {
    const given = values && typeof values === "object" && !Array.isArray(values) ? Object.entries(values) : [];
    if (!given.length || given.length > 500) throw new EngineError("invalid_input", "values names 1 to 500 choices");
    for (const [key, value] of given) {
      if (!key || key.length > 500 || key === "__proto__" || [...key].some((character) => character.charCodeAt(0) < 32)) throw new EngineError("invalid_input", "A choice's name is 1 to 500 characters, none of them control characters.");
      if (value !== null && (typeof value !== "string" || value.length > MAX_VALUE)) throw new EngineError("invalid_input", `A choice is text of at most ${MAX_VALUE / 1024} KB, or null to remove it.`);
    }
    return this.#serialize(this.#file, async () => {
      const stored = await readStoredAsync(this.#file, {} as Record<string, string>, this.#check);
      refuseUnreadable(stored, "ui.json");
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
      await writeStoredAsync(this.#file, { version: 1, values: next });
      return changed;
    });
  }
}
