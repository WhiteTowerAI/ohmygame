import type { EngineEvent, EventType } from "@omg/protocol";

const KEEP = 1_000;

/** Everything observable, in order. Frontends follow it to stay live; `since` resumes a stream. */
export class EventLog {
  #next = 1;
  readonly #recent: EngineEvent[] = [];
  readonly #listeners = new Set<(event: EngineEvent) => void>();

  publish(type: EventType, data: unknown): EngineEvent {
    const event: EngineEvent = { id: this.#next++, type, at: new Date().toISOString(), data };
    this.#recent.push(event);
    if (this.#recent.length > KEEP) this.#recent.shift();
    for (const listener of this.#listeners) listener(event);
    return event;
  }

  since(id: number): EngineEvent[] {
    return this.#recent.filter((event) => event.id > id);
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
