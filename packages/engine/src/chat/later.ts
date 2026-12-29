// Messages to send later (`omg chat later`, `/later` in a chat), as OhMyGame's scheduled messages: kept in
// `<home>/chat-later.json`, looked at every 30 seconds while the engine runs, which they keep running. One that came
// due while the engine was stopped is marked missed and never sent by itself: the person sends or removes it, so an
// agent doesn't start working (and spending) at a time nobody chose.
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { ChatLater } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { readStored, unreadableError, writeStored } from "../core/stored.ts";

const TICK_MS = 30_000;
const MINUTE_MS = 60_000;
const UNIT_MS: Record<string, number> = { s: 1000, m: MINUTE_MS, h: 60 * MINUTE_MS, d: 24 * 60 * MINUTE_MS };
/** The furthest ahead a message can be set: OhMyGame's limit. */
const LONGEST_MS = 365 * UNIT_MS.d!;
/** After a usage limit's reported reset, so the first request isn't refused again (OhMyGame's margin). */
export const LIMIT_MARGIN_MS = 30_000;
/** Sent when no words are given: text sent to agents stays in English. */
export const CONTINUE = "Continue where you left off.";

/** A scheduled message, with where it goes. */
export interface Stored extends ChatLater {
  project: string;
  chat: string;
}

/**
 * When `when` means, from `now`: `30m`, `2h`, `1d` (a plain number is hours), a clock time `02:30` (its next time
 * on this computer's clock), or `limit`: once the agent's usage limit resets, from `limitAt`.
 */
export function laterTime(when: string, now: number, limitAt: () => number | undefined): { at: number; afterLimit?: true } {
  const value = when.trim().toLowerCase();
  if (value === "limit") {
    const at = limitAt();
    if (at === undefined) throw new EngineError("invalid_input", "The agent hasn't said it is at a usage limit, so there is no reset to wait for; choose a time, such as 30m, 2h, 1d or 02:30.");
    return { at: Math.max(at, now), afterLimit: true };
  }
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (clock) {
    const today = new Date(now);
    const on = (day: number) => new Date(today.getFullYear(), today.getMonth(), day, Number(clock[1]), Number(clock[2])).getTime();
    const next = on(today.getDate());
    return { at: next > now ? next : on(today.getDate() + 1) };
  }
  const duration = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(value);
  const delay = duration ? Number(duration[1]) * UNIT_MS[duration[2] || "h"]! : NaN;
  if (!(delay > 0 && delay <= LONGEST_MS)) throw new EngineError("invalid_input", `${when} isn't a time to send at: use 30m, 2h, 1d or 02:30 (a plain number is hours), or limit for when the usage limit resets.`);
  return { at: now + Math.round(delay) };
}

export interface LaterHooks {
  /** Returns false to defer a due item until the target project/chat can accept work (e.g. during a delegation reservation). */
  canSend?(item: Stored): boolean;
  /** A message came due: send it. */
  due(item: Stored): void;
  /** The chat's scheduled messages changed. */
  changed(project: string, chat: string): void;
  /** Pending messages keep the engine from stopping for being idle. */
  activity(): void;
  log(message: string): void;
}

export class Later {
  readonly #file: string;
  readonly #hooks: LaterHooks;
  readonly #tickMs: number;
  #items: Stored[] = [];
  /** chat-later.json is there but this version can't read it: never written over. */
  #unreadable = false;
  #timer?: NodeJS.Timeout;

  constructor(home: string, hooks: LaterHooks, tickMs = TICK_MS) {
    this.#file = path.join(home, "chat-later.json");
    this.#hooks = hooks;
    this.#tickMs = tickMs;
  }

  /** Reads what was set; what came due meanwhile is missed. Then looks every tick. */
  start(): void {
    try {
      const stored = readStored(this.#file, [] as Stored[], (value) => (value.version === 1 && Array.isArray(value.items) ? (value.items as Stored[]) : undefined));
      this.#items = stored.value;
      if (stored.unreadable) {
        this.#unreadable = true;
        this.#hooks.log(`scheduled messages not read: ${this.#file} is from another version or damaged`);
      }
    } catch (cause) {
      this.#hooks.log(`scheduled messages not read: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    const now = Date.now();
    const missed = this.#items.filter((item) => !item.missed && Date.parse(item.at) <= now);
    for (const item of missed) item.missed = true;
    if (missed.length) {
      this.#save();
      for (const item of missed) this.#hooks.changed(item.project, item.chat);
    }
    this.#timer = setInterval(() => this.#check(), this.#tickMs);
    this.#timer.unref();
    if (this.#items.some((item) => !item.missed)) this.#hooks.activity();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  list(project: string, chat: string): ChatLater[] {
    return this.#items.filter((item) => item.project === project && item.chat === chat).map(({ project: _project, chat: _chat, ...item }) => item);
  }

  add(project: string, chat: string, text: string, at: number, afterLimit?: true): ChatLater {
    if (this.#unreadable) throw unreadableError(this.#file);
    const item: Stored = { id: `l${randomBytes(3).toString("hex")}`, project, chat, text, at: new Date(at).toISOString(), ...(afterLimit ? { afterLimit } : {}) };
    this.#items.push(item);
    this.#items.sort((a, b) => a.at.localeCompare(b.at));
    this.#save();
    this.#hooks.changed(project, chat);
    this.#hooks.activity();
    const { project: _project, chat: _chat, ...shown } = item;
    return shown;
  }

  remove(project: string, chat: string, id: string): ChatLater {
    const index = this.#items.findIndex((item) => item.id === id && item.project === project && item.chat === chat);
    if (index < 0) throw new EngineError("not_found", `Chat ${chat} has no scheduled message ${id}; \`omg chat show\` lists them.`);
    const [{ project: _project, chat: _chat, ...gone }] = this.#items.splice(index, 1) as [Stored];
    this.#save();
    this.#hooks.changed(project, chat);
    return gone;
  }

  /** Takes out every message set for a chat that is gone. */
  drop(project: string, chat: string): void {
    this.#drop(project, chat, () => false);
  }

  /** Cancels pending after-limit continuation messages for `chat` once the person sends a message or switches model/agent. */
  dropAfterLimit(project: string, chat: string): void {
    this.#drop(project, chat, (item) => !item.afterLimit);
  }

  #drop(project: string, chat: string, keep: (item: Stored) => boolean): void {
    const kept = this.#items.filter((item) => item.project !== project || item.chat !== chat || keep(item));
    if (kept.length === this.#items.length) return;
    this.#items = kept;
    this.#save();
    this.#hooks.changed(project, chat);
  }

  /** Immediately checks for due messages (e.g. when a delegation reservation releases). */
  check(): void {
    this.#check();
  }

  /** Sends what came due. */
  #check(): void {
    const now = Date.now();
    const due = this.#items.filter((item) => !item.missed && Date.parse(item.at) <= now && (!this.#hooks.canSend || this.#hooks.canSend(item)));
    if (due.length) {
      this.#items = this.#items.filter((item) => !due.includes(item));
      this.#save();
      for (const item of due) {
        this.#hooks.changed(item.project, item.chat);
        this.#hooks.due(item);
      }
    }
    if (this.#items.some((item) => !item.missed)) this.#hooks.activity();
  }

  #save(): void {
    if (this.#unreadable) return;
    try {
      writeStored(this.#file, { version: 1, items: this.#items });
    } catch (cause) {
      this.#hooks.log(`scheduled messages not saved: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
}
