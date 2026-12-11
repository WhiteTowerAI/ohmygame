import { randomBytes } from "node:crypto";
import type { EngineEvent, EventType } from "@omg/protocol";

const KEEP = 4_000;

/** Everything observable, in order. Frontends follow it to stay live; `since` resumes a stream. */
export class EventLog {
  /** This run of the engine: event ids start again at 1 with the next, so a page that sees it change reads its state again. */
  readonly boot = randomBytes(6).toString("hex");
  #next = 1;
  #recent: EngineEvent[] = [];
  #head = 0;
  readonly #listeners = new Set<(event: EngineEvent) => void>();
  /** How to end each open stream. */
  readonly #streams = new Set<() => void>();

  publish(type: EventType, data: unknown): EngineEvent {
    const event: EngineEvent = { id: this.#next++, type, at: new Date().toISOString(), data };
    this.#recent.push(event);
    if (this.#recent.length - this.#head > KEEP) {
      this.#head++;
      if (this.#head >= KEEP) {
        this.#recent = this.#recent.slice(this.#head);
        this.#head = 0;
      }
    }
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not drop events for others or fail the publisher.
      }
    }
    return event;
  }

  /** The id of the latest event, 0 before the first. */
  get latest(): number {
    return this.#next - 1;
  }

  /** The id of the oldest event still kept (the next one's when none is): one asking `since` an earlier id missed some. */
  get oldest(): number {
    return this.#recent[this.#head]?.id ?? this.#next;
  }

  since(id: number): EngineEvent[] {
    const out: EngineEvent[] = [];
    for (let i = this.#head; i < this.#recent.length; i++) {
      const event = this.#recent[i]!;
      if (event.id > id) out.push(event);
    }
    return out;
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
