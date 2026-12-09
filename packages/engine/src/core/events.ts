import { randomBytes } from "node:crypto";
import type { EngineEvent, EventType } from "@omg/protocol";

const KEEP = 1_000;

/** Everything observable, in order. Frontends follow it to stay live; `since` resumes a stream. */
export class EventLog {
  /** This run of the engine: event ids start again at 1 with the next, so a page that sees it change reads its state again. */
  readonly boot = randomBytes(6).toString("hex");
  #next = 1;
  readonly #recent: EngineEvent[] = [];
  readonly #listeners = new Set<(event: EngineEvent) => void>();
  /** How to end each open stream. */
  readonly #streams = new Set<() => void>();

  publish(type: EventType, data: unknown): EngineEvent {
    const event: EngineEvent = { id: this.#next++, type, at: new Date().toISOString(), data };
    this.#recent.push(event);
    if (this.#recent.length > KEEP) this.#recent.shift();
    for (const listener of this.#listeners) listener(event);
    return event;
  }

  /** The id of the latest event, 0 before the first. */
  get latest(): number {
    return this.#next - 1;
  }

  /** The id of the oldest event still kept (the next one's when none is): one asking `since` an earlier id missed some. */
  get oldest(): number {
    return this.#recent[0]?.id ?? this.#next;
  }

  since(id: number): EngineEvent[] {
    return this.#recent.filter((event) => event.id > id);
  }

  /** An open stream, ended by `drop`. Returns a function that forgets it. */
  opened(end: () => void): () => void {
    this.#streams.add(end);
    return () => this.#streams.delete(end);
  }

  /** Ends every open stream, as a dropped network does (`omg test drop-events`); returns how many. */
  drop(): number {
    const ends = [...this.#streams];
    for (const end of ends) end();
    return ends.length;
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
