import { randomBytes } from "node:crypto";
import type { EngineEvent, EventType } from "@omg/protocol";

const KEEP = 4_000;
const MAX_RECENT_BYTES = 16 * 1024 * 1024;
const EVENT_OVERHEAD_BYTES = 96;

/** Fast, allocation-free byte estimate for bounding retained events and job results in memory. */
export function approxBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  switch (typeof value) {
    case "string":
      return value.length * 2 + 16;
    case "number":
    case "boolean":
      return 8;
    case "bigint":
      return 16;
    case "object": {
      if (ArrayBuffer.isView(value)) return value.byteLength + 32;
      if (value instanceof ArrayBuffer) return value.byteLength + 32;
      if (depth >= 8) return 64;
      if (Array.isArray(value)) {
        let total = 32;
        for (let i = 0; i < value.length; i++) total += approxBytes(value[i], depth + 1);
        return total;
      }
      let total = 32;
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        total += key.length * 2 + 16 + approxBytes(entry, depth + 1);
      }
      return total;
    }
    default:
      return 16;
  }
}

export interface EventLogOptions {
  maxCount?: number;
  maxBytes?: number;
}

/** Everything observable, in order. Frontends follow it to stay live; `since` resumes a stream. */
export class EventLog {
  /** This run of the engine: event ids start again at 1 with the next, so a page that sees it change reads its state again. */
  readonly boot = randomBytes(6).toString("hex");
  readonly #maxCount: number;
  readonly #maxBytes: number;
  #next = 1;
  #recent: (EngineEvent | undefined)[] = [];
  #recentSizes: number[] = [];
  #recentBytes = 0;
  #head = 0;
  readonly #listeners = new Set<(event: EngineEvent) => void>();
  /** How to end each open stream. */
  readonly #streams = new Set<() => void>();

  constructor(options: EventLogOptions = {}) {
    this.#maxCount = Math.max(1, options.maxCount ?? KEEP);
    this.#maxBytes = Math.max(1024, options.maxBytes ?? MAX_RECENT_BYTES);
  }

  publish(type: EventType, data: unknown): EngineEvent {
    const event: EngineEvent = { id: this.#next++, type, at: new Date().toISOString(), data };
    const size = EVENT_OVERHEAD_BYTES + approxBytes(data);
    this.#recent.push(event);
    this.#recentSizes.push(size);
    this.#recentBytes += size;
    while (
      this.#recent.length - this.#head > this.#maxCount ||
      (this.#recentBytes > this.#maxBytes && this.#recent.length - this.#head > 1)
    ) {
      this.#recentBytes -= this.#recentSizes[this.#head]!;
      // Clear evicted slots immediately so V8 does not retain up to 2× history before compaction.
      this.#recent[this.#head] = undefined;
      this.#recentSizes[this.#head] = 0;
      this.#head++;
    }
    if (this.#head >= this.#maxCount || (this.#head >= 1024 && this.#head * 2 >= this.#recent.length)) {
      this.#recent = this.#recent.slice(this.#head);
      this.#recentSizes = this.#recentSizes.slice(this.#head);
      this.#head = 0;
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

  /** Number of active event subscribers (used by diagnostics and leak regression tests). */
  get subscriberCount(): number {
    return this.#listeners.size;
  }

  /** Approximate bytes retained in the recent replay buffer. */
  get recentBytes(): number {
    return this.#recentBytes;
  }

  since(id: number): EngineEvent[] {
    const out: EngineEvent[] = [];
    for (let i = this.#head; i < this.#recent.length; i++) {
      const event = this.#recent[i]!;
      if (event.id > id) out.push(event);
    }
    return out;
  }

  /** Number of open SSE event streams currently attached. */
  get streamCount(): number {
    return this.#streams.size;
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
