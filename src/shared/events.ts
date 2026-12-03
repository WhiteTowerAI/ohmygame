import { EventEmitter } from "node:events";
import type { RuntimeEvent, RuntimeEventData, RuntimeEventType } from "./contracts.js";

// A symbol cannot collide with a project ID.
const ALL_PROJECTS = Symbol("all projects");

/** Events that carry a conversation's whole state of something, so only the latest needs replaying. */
const SNAPSHOT_EVENTS: ReadonlySet<RuntimeEventType> = new Set(["agent.nativeActivity.changed"]);

export class RuntimeEventBus {
  readonly #emitter = new EventEmitter();
  readonly #events: RuntimeEvent[] = [];
  readonly #droppedThrough = new Map<string, number>();
  #nextId = 1;

  constructor(private readonly capacity = 1_000, private readonly projectEvent?: (event: RuntimeEvent) => RuntimeEvent) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error("Event capacity must be a positive integer");
    }
  }

  publish<T extends RuntimeEventType>(
    projectId: string,
    type: T,
    data: RuntimeEventData[T],
    scope: { conversationId: string; turnId?: string } | undefined = undefined,
    replayData?: RuntimeEventData[T],
  ): RuntimeEvent<T> {
    const rawEvent = {
      id: this.#nextId++,
      projectId,
      ...scope,
      type,
      timestamp: new Date().toISOString(),
      data,
    } as RuntimeEvent<T>;
    const event = (this.projectEvent?.(rawEvent) ?? rawEvent) as RuntimeEvent<T>;
    // A newer snapshot replaces the last one, so frequent snapshots don't push other events out.
    if (SNAPSHOT_EVENTS.has(type)) {
      const superseded = this.#events.findLastIndex((old) =>
        old.type === type && old.projectId === projectId && old.conversationId === scope?.conversationId);
      if (superseded >= 0) this.#events.splice(superseded, 1);
    }
    // A projected event already has a bounded payload and preserves image references on replay.
    this.#events.push(event !== rawEvent || replayData === undefined ? event : { ...event, data: replayData } as RuntimeEvent<T>);
    if (this.#events.length > this.capacity) {
      const dropped = this.#events.splice(0, this.#events.length - this.capacity);
      for (const oldEvent of dropped) this.#markDropped(oldEvent.projectId, oldEvent.id);
    }
    this.#emitter.emit(projectId, event);
    this.#emitter.emit(ALL_PROJECTS, event);
    return event;
  }

  since(projectId: string, cursor = 0): RuntimeEvent[] {
    return this.#events.filter((event) => event.projectId === projectId && event.id > cursor);
  }

  cursor(): number {
    return this.#nextId - 1;
  }

  canReplay(projectId: string, cursor: number): boolean {
    return cursor >= (this.#droppedThrough.get(projectId) ?? 0);
  }

  expireThrough(projectId: string, eventId: number): void {
    this.#markDropped(projectId, eventId);
  }

  /** Every project's events, for observers such as the activity log. */
  subscribeAll(listener: (event: RuntimeEvent) => void): () => void {
    this.#emitter.on(ALL_PROJECTS, listener);
    return () => this.#emitter.off(ALL_PROJECTS, listener);
  }

  subscribe(projectId: string, listener: (event: RuntimeEvent) => void): () => void {
    this.#emitter.on(projectId, listener);
    return () => this.#emitter.off(projectId, listener);
  }

  #markDropped(projectId: string, eventId: number): void {
    this.#droppedThrough.set(projectId, Math.max(eventId, this.#droppedThrough.get(projectId) ?? 0));
  }
}
