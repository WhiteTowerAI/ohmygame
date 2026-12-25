// A chat's record in the project: `.ohmygame/chats/<id>.jsonl`, one JSON object a line, only ever appended.
// `{"meta": {...}}` lines set the chat's facts (later ones win, key by key); `{"item": {...}}` lines add an item
// or replace the one with the same id; `{"turn": {...}}` lines note where the agent's own session was at a turn
// (later ones for the same user item win). It is what people read back, not the agent's context: the agent keeps
// that itself, and `meta.session` says which of its sessions to resume.
import { appendFileSync, type BigIntStats, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import type { ChatErrorDiagnostics, ChatItem, ChatPermissionMode } from "@omg/protocol";
import { normalizeProxyUrl } from "../core/network.ts";
import { redactSecrets } from "../core/redact.ts";

export const CHATS_FOLDER = path.join(".ohmygame", "chats");
const VERSION = 1;
/** Shared capacity for in-memory loaded chats (`Chats`) and parsed `.jsonl` transcripts (`ChatFileCache`). */
export const MAX_LOADED_CHATS = 40;
/** Lightweight summary cache capacity so scanning 41+ chats never thrashes the full-transcript LRU. */
const MAX_CHAT_SUMMARIES = 500;
/** Trailing prefix bytes verified before taking the incremental-append path (catches in-place rewrites with the same inode). */
const TAIL_CHECK_BYTES = 64;
const NEWLINE_BYTE = Buffer.from([0x0a]);

export interface ChatMeta {
  version: number;
  id: string;
  agent: string;
  title: string;
  createdAt: string;
  /** The agent's own session id; null once the chat went back to before its first turn. */
  session?: string | null;
  /** The agent's model, by its id; its default when absent or null. */
  model?: string | null;
  /** How hard the model thinks, one of its `efforts`; null or absent: the agent's own. */
  effort?: string | null;
  /** Speed tier for the model (one of its `speeds`, or `"standard"`); null or absent: the agent's own. */
  speed?: string | null;
  /** The next start makes a new session from another (`StartOptions.fork`); null once it has. */
  fork?: { session: string; through?: string; before?: string } | null;
  /** Told to the agent with the next message: the conversation so far, for a session that starts without it. */
  handoff?: string | null;
  /** The person stopped the previous turn before it finished; cleared once the next turn tells the agent. */
  interrupted?: boolean | null;
  /** Auto: the agent's questions and OhMyGame's spending are answered yes without asking (not publishing); null once off. */
  auto?: boolean | null;
  /** Permission mode (`chat_mode`): ask, accept-edits, auto, or bypass; null falls back to default. */
  permission?: ChatPermissionMode | null;
  /** What the person answered "always" for in this chat, by the key its question had (`Chats.ask`). */
  allowed?: string[];
  /** A plugin page's own chat (`<plugin>/<page>`): only that page lists it (`chat_list --panel`), and it names no project. */
  panel?: string;
  /** When the person archived it; null once brought back. */
  archived?: string | null;
  /**
   * The other agents this chat had, by name, each as it was when the chat moved on from it: its session, the last
   * item it saw, and its model and effort. Gone when it is the chat's agent again; null once the chat went back.
   */
  others?: Record<string, AgentStay> | null;
}

/** An agent the chat moved on from (`ChatMeta.others`). */
export interface AgentStay {
  session: string;
  seen: string;
  model?: string;
  effort?: string;
  speed?: string;
}

/**
 * A turn the person's message `item` started: the agent's session it ran in, and the agent's mark for it
 * (`DriverSink.mark`) once it said one, so the chat can go back to it.
 */
export interface TurnPoint {
  item: string;
  session?: string;
  mark?: string;
}

export interface StoredChat {
  meta: ChatMeta;
  items: ChatItem[];
  /** By the user item that started each turn. */
  turns: Map<string, TurnPoint>;
  updatedAt: string;
}

interface ParsedChatState {
  meta: Partial<ChatMeta>;
  items: Map<string, ChatItem>;
  turns: Map<string, TurnPoint>;
  lastItemId?: string;
  updatedAt: string;
}

interface CachedChat extends ParsedChatState {
  sig: string;
  ino: bigint;
  /** Byte offset of the last `\n`-terminated line folded into `meta`/`items`/`turns`. */
  offset: number;
  /** Up to `TAIL_CHECK_BYTES` immediately preceding `offset` (always ends with `\n` when `offset > 0`). */
  tail: Buffer;
}

interface CachedSummary {
  sig: string;
  meta: ChatMeta;
  updatedAt: string;
  lastItemId?: string;
  lastItemAt?: string;
  itemIds: Set<string>;
}

interface CachedUsage {
  sig: string;
  meta: ChatMeta;
  items: Map<string, ChatUsageItem>;
  lastItemId?: string;
  updatedAt: string;
}

class BoundedLru<T> {
  readonly #entries = new Map<string, T>();
  readonly #maxEntries: number;

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  get(key: string): T | undefined {
    return this.#entries.get(key);
  }

  touch(key: string, entry: T): void {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
  }

  set(key: string, entry: T): void {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  deletePrefix(prefix: string): void {
    for (const key of this.#entries.keys()) {
      if (key === prefix || key.startsWith(prefix)) this.#entries.delete(key);
    }
  }
}

const chatFileCache = new BoundedLru<CachedChat>(MAX_LOADED_CHATS);
const chatSummaryCache = new BoundedLru<CachedSummary>(MAX_CHAT_SUMMARIES);
const chatUsageCache = new BoundedLru<CachedUsage>(MAX_CHAT_SUMMARIES);

/** Drops cached `.jsonl` transcripts, summaries, and usage views for `project` (called when a project is released or renamed). */
export function forgetProjectChats(project: string): void {
  const folder = path.resolve(project, CHATS_FOLDER);
  const prefix = folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`;
  chatFileCache.deletePrefix(prefix);
  chatSummaryCache.deletePrefix(prefix);
  chatUsageCache.deletePrefix(prefix);
}

const statSig = (stat: BigIntStats): string => `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

function isValidMeta(id: string, meta: Partial<ChatMeta>): meta is ChatMeta {
  return meta.id === id && Boolean(meta.agent) && (meta.version ?? 0) <= VERSION;
}

type ChatRecord = { meta?: Partial<ChatMeta>; item?: ChatItem; turn?: TurnPoint };

function applyParsedRecord(value: ChatRecord, state: ParsedChatState): void {
  if (value.meta) state.meta = { ...state.meta, ...value.meta };
  if (value.item?.id) {
    if (!state.items.has(value.item.id)) state.lastItemId = value.item.id;
    state.items.set(value.item.id, value.item);
  }
  if (typeof value.turn?.item === "string") state.turns.set(value.turn.item, value.turn);
}

function applyLines(text: string, state: ParsedChatState): void {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let value: ChatRecord;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    applyParsedRecord(value, state);
  }
  state.updatedAt = (state.lastItemId ? state.items.get(state.lastItemId)?.at : undefined) ?? state.meta.createdAt ?? "";
}

function cloneJsonValue<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return (typeof value === "number" ? (Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null) : value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined || typeof item === "function" || typeof item === "symbol" ? null : cloneJsonValue(item))) as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") out[k] = cloneJsonValue(v);
  }
  return out as T;
}

function cloneMeta(meta: ChatMeta): ChatMeta {
  return {
    ...meta,
    ...(meta.allowed ? { allowed: [...meta.allowed] } : {}),
    ...(meta.others ? { others: Object.fromEntries(Object.entries(meta.others).map(([agent, stay]) => [agent, { ...stay }])) } : {}),
    ...(meta.fork ? { fork: { ...meta.fork } } : {}),
  };
}

export interface ChatMetaSummary {
  meta: ChatMeta;
  updatedAt: string;
}

export interface ChatUsageItem {
  id: string;
  at: string;
  kind: ChatItem["kind"];
  steered?: boolean;
  agent?: string;
  model?: string;
  usage?: Extract<ChatItem, { kind: "usage" }>["usage"];
}

export interface ChatUsageView {
  agent: string;
  model?: string;
  updatedAt: string;
  items: ChatUsageItem[];
}

function toMetaSummary(id: string, state: ParsedChatState): ChatMetaSummary | undefined {
  if (!isValidMeta(id, state.meta)) return undefined;
  return { meta: cloneMeta(state.meta), updatedAt: state.updatedAt };
}

function toUsageItem(item: ChatItem): ChatUsageItem {
  return {
    id: item.id,
    at: item.at,
    kind: item.kind,
    ...(item.kind === "user" && item.steered ? { steered: true } : {}),
    ...(item.kind === "usage"
      ? {
          ...(item.agent ? { agent: item.agent } : {}),
          ...(item.model ? { model: item.model } : {}),
          usage: cloneJsonValue(item.usage),
        }
      : {}),
  };
}

function cloneUsageItem(item: ChatUsageItem): ChatUsageItem {
  return item.usage ? { ...item, usage: { ...item.usage } } : { ...item };
}

function toUsageView(id: string, state: ParsedChatState): ChatUsageView | undefined {
  if (!isValidMeta(id, state.meta)) return undefined;
  return {
    agent: state.meta.agent,
    ...(state.meta.model ? { model: state.meta.model } : {}),
    updatedAt: state.updatedAt,
    items: Array.from(state.items.values(), toUsageItem),
  };
}

function toStoredChat(id: string, state: ParsedChatState): StoredChat | undefined {
  if (!isValidMeta(id, state.meta)) return undefined;
  return {
    meta: cloneMeta(state.meta),
    items: Array.from(state.items.values(), (item) => structuredClone(item)),
    turns: new Map(Array.from(state.turns, ([key, point]) => [key, { ...point }])),
    updatedAt: state.updatedAt,
  };
}

function tailOf(buf: Buffer, end: number, appendNewline = false): Buffer {
  if (appendNewline) {
    const keep = Math.min(end, TAIL_CHECK_BYTES - 1);
    return Buffer.concat([buf.subarray(end - keep, end), NEWLINE_BYTE]);
  }
  const start = Math.max(0, end - TAIL_CHECK_BYTES);
  return Buffer.from(buf.subarray(start, end));
}

function advanceTail(prevTail: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= TAIL_CHECK_BYTES) return Buffer.from(chunk.subarray(chunk.length - TAIL_CHECK_BYTES));
  const keep = Math.min(prevTail.length, TAIL_CHECK_BYTES - chunk.length);
  return Buffer.concat([prevTail.subarray(prevTail.length - keep), chunk]);
}

function writeAllSync(fd: number, buf: Buffer): void {
  let written = 0;
  while (written < buf.length) {
    written += writeSync(fd, buf, written, buf.length - written);
  }
}

function foldChunkState(
  target: string,
  cacheKey: string,
  id: string,
  stat: BigIntStats,
  buf: Buffer,
  checkLen: number,
  baseOffset: number,
  state: ParsedChatState,
  cacheable: boolean,
): ParsedChatState | undefined {
  const rawChunk = checkLen > 0 ? buf.subarray(checkLen) : buf;
  const totalSize = baseOffset + rawChunk.length;
  // A crash mid-write can leave an unterminated trailing line; close it so the next append starts cleanly.
  if (rawChunk.length > 0 && rawChunk[rawChunk.length - 1] !== 0x0a) {
    let repaired: BigIntStats | undefined;
    try {
      appendFileSync(target, "\n");
      const nextStat = statSync(target, { bigint: true });
      if (nextStat.ino === stat.ino && Number(nextStat.size) === totalSize + 1) repaired = nextStat;
    } catch {}
    if (repaired) {
      applyLines(rawChunk.toString("utf8"), state);
      const valid = isValidMeta(id, state.meta);
      if (valid && cacheable) {
        chatFileCache.set(cacheKey, {
          ...state,
          sig: statSig(repaired),
          ino: repaired.ino,
          offset: totalSize + 1,
          tail: tailOf(buf, buf.length, true),
        });
      } else {
        chatFileCache.delete(cacheKey);
      }
      return valid ? state : undefined;
    }
    // Could not repair trailing newline (e.g. read-only file): cache only complete `\n`-terminated lines and keep sig empty
    // so subsequent reads re-inspect the unterminated tail instead of skipping it.
    const lastNl = rawChunk.lastIndexOf(0x0a);
    const completeLen = lastNl + 1;
    if (completeLen > 0) applyLines(rawChunk.subarray(0, completeLen).toString("utf8"), state);
    const snapshot: ParsedChatState = {
      meta: { ...state.meta },
      items: new Map(state.items),
      turns: new Map(state.turns),
      lastItemId: state.lastItemId,
      updatedAt: state.updatedAt,
    };
    applyLines(rawChunk.subarray(completeLen).toString("utf8"), snapshot);
    const valid = isValidMeta(id, snapshot.meta);
    const completeOffset = baseOffset + completeLen;
    if (valid && cacheable && completeOffset > 0 && isValidMeta(id, state.meta)) {
      chatFileCache.set(cacheKey, {
        ...state,
        sig: "",
        ino: stat.ino,
        offset: completeOffset,
        tail: tailOf(buf, checkLen + completeLen),
      });
    } else {
      chatFileCache.delete(cacheKey);
    }
    return valid ? snapshot : undefined;
  }

  if (rawChunk.length > 0) applyLines(rawChunk.toString("utf8"), state);
  const valid = isValidMeta(id, state.meta);
  if (valid && cacheable) {
    chatFileCache.set(cacheKey, {
      ...state,
      sig: statSig(stat),
      ino: stat.ino,
      offset: totalSize,
      tail: tailOf(buf, buf.length),
    });
  } else {
    chatFileCache.delete(cacheKey);
  }
  return valid ? state : undefined;
}

const file = (project: string, id: string) => path.join(project, CHATS_FOLDER, `${id}.jsonl`);

export function chatExists(project: string, id: string): boolean {
  return /^[a-z0-9]+$/.test(id) && existsSync(file(project, id));
}

export function createChat(project: string, meta: Omit<ChatMeta, "version">): ChatMeta {
  mkdirSync(path.join(project, CHATS_FOLDER), { recursive: true });
  const target = file(project, meta.id);
  const full = { version: VERSION, ...meta };
  const lineBuf = Buffer.from(`${JSON.stringify({ meta: full })}\n`, "utf8");
  const cacheKey = path.resolve(target);
  let stat: BigIntStats | undefined;
  const fd = openSync(target, "wx");
  try {
    writeAllSync(fd, lineBuf);
    try {
      stat = fstatSync(fd, { bigint: true });
    } catch {}
  } finally {
    closeSync(fd);
  }
  const cachedMeta = cloneJsonValue(full);
  if (stat && Number(stat.size) === lineBuf.length && isValidMeta(meta.id, cachedMeta)) {
    const sig = statSig(stat);
    const updatedAt = cachedMeta.createdAt ?? "";
    chatFileCache.set(cacheKey, { meta: cachedMeta, items: new Map(), turns: new Map(), updatedAt, sig, ino: stat.ino, offset: lineBuf.length, tail: tailOf(lineBuf, lineBuf.length) });
    chatSummaryCache.set(cacheKey, { sig, meta: cloneMeta(cachedMeta), updatedAt, itemIds: new Set() });
    chatUsageCache.set(cacheKey, { sig, meta: cloneMeta(cachedMeta), items: new Map(), updatedAt });
  } else {
    chatFileCache.delete(cacheKey);
    chatSummaryCache.delete(cacheKey);
    chatUsageCache.delete(cacheKey);
  }
  return full;
}

function applySummaryRecord(id: string, record: ChatRecord, entry: { meta: Partial<ChatMeta>; updatedAt: string; lastItemId?: string; lastItemAt?: string; itemIds: Set<string> }): boolean {
  if (record.meta) entry.meta = { ...entry.meta, ...record.meta };
  if (record.item?.id) {
    const at = typeof record.item.at === "string" ? record.item.at : undefined;
    if (!entry.itemIds.has(record.item.id)) {
      entry.itemIds.add(record.item.id);
      entry.lastItemId = record.item.id;
      entry.lastItemAt = at;
    } else if (entry.lastItemId === record.item.id && at !== undefined) {
      entry.lastItemAt = at;
    }
  }
  entry.updatedAt = entry.lastItemAt ?? entry.meta.createdAt ?? "";
  return isValidMeta(id, entry.meta);
}

function applyUsageRecord(id: string, record: ChatRecord, entry: { meta: Partial<ChatMeta>; items: Map<string, ChatUsageItem>; lastItemId?: string; updatedAt: string }): boolean {
  if (record.meta) entry.meta = { ...entry.meta, ...record.meta };
  if (record.item?.id) {
    if (!entry.items.has(record.item.id)) entry.lastItemId = record.item.id;
    entry.items.set(record.item.id, toUsageItem(record.item));
  }
  entry.updatedAt = (entry.lastItemId ? entry.items.get(entry.lastItemId)?.at : undefined) ?? entry.meta.createdAt ?? "";
  return isValidMeta(id, entry.meta);
}

function advanceProjection<T extends { sig: string }>(
  cache: BoundedLru<T>,
  cacheKey: string,
  cleanAppend: boolean,
  beforeSig: string,
  afterSig: string,
  apply: (entry: T) => boolean,
): void {
  const entry = cache.get(cacheKey);
  if (!entry) return;
  if (cleanAppend && entry.sig === beforeSig && apply(entry)) {
    entry.sig = afterSig;
    cache.touch(cacheKey, entry);
  } else {
    cache.delete(cacheKey);
  }
}

function appendRecord(project: string, id: string, record: ChatRecord): void {
  const target = file(project, id);
  const cacheKey = path.resolve(target);
  const cachedFile = chatFileCache.get(cacheKey);
  const lineBuf = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  if (!cachedFile && !chatSummaryCache.get(cacheKey) && !chatUsageCache.get(cacheKey)) {
    appendFileSync(target, lineBuf);
    return;
  }
  let beforeStat: BigIntStats | undefined;
  let afterStat: BigIntStats | undefined;
  const fd = openSync(target, "a");
  try {
    try { beforeStat = fstatSync(fd, { bigint: true }); } catch {}
    writeAllSync(fd, lineBuf);
    try { afterStat = fstatSync(fd, { bigint: true }); } catch {}
  } finally {
    closeSync(fd);
  }
  const cleanAppend = Boolean(beforeStat && afterStat && afterStat.ino === beforeStat.ino && afterStat.size === beforeStat.size + BigInt(lineBuf.length));
  const beforeSig = beforeStat ? statSig(beforeStat) : "";
  const afterSig = afterStat ? statSig(afterStat) : "";
  const cloned = cleanAppend ? cloneJsonValue(record) : record;

  if (cachedFile && cleanAppend && cachedFile.sig === beforeSig && cachedFile.ino === beforeStat!.ino && BigInt(cachedFile.offset) === beforeStat!.size) {
    applyParsedRecord(cloned, cachedFile);
    cachedFile.updatedAt = (cachedFile.lastItemId ? cachedFile.items.get(cachedFile.lastItemId)?.at : undefined) ?? cachedFile.meta.createdAt ?? "";
    if (isValidMeta(id, cachedFile.meta)) {
      cachedFile.sig = afterSig;
      cachedFile.offset += lineBuf.length;
      cachedFile.tail = advanceTail(cachedFile.tail, lineBuf);
      chatFileCache.touch(cacheKey, cachedFile);
    } else {
      chatFileCache.delete(cacheKey);
    }
  }
  advanceProjection(chatSummaryCache, cacheKey, cleanAppend, beforeSig, afterSig, (entry) => applySummaryRecord(id, cloned, entry));
  advanceProjection(chatUsageCache, cacheKey, cleanAppend, beforeSig, afterSig, (entry) => applyUsageRecord(id, cloned, entry));
}

export function appendMeta(project: string, id: string, meta: Partial<ChatMeta>): void {
  appendRecord(project, id, { meta });
}

export function appendItem(project: string, id: string, item: ChatItem): void {
  appendRecord(project, id, { item });
}

export function appendTurn(project: string, id: string, turn: TurnPoint): void {
  appendRecord(project, id, { turn });
}

function readChatState(project: string, id: string): ParsedChatState | undefined {
  const target = file(project, id);
  const cacheKey = path.resolve(target);
  let stat: BigIntStats;
  try {
    stat = statSync(target, { bigint: true });
  } catch {
    chatFileCache.delete(cacheKey);
    return undefined;
  }
  const size = Number(stat.size);
  const sig = statSig(stat);
  const cached = chatFileCache.get(cacheKey);

  // Fast cache hit: file stat unchanged -> 0 file reads and 0 JSON.parse.
  if (cached && cached.sig === sig) {
    chatFileCache.touch(cacheKey, cached);
    return cached;
  }

  // Incremental append hit: same inode, file grew past our last complete `\n` offset, and prefix tail matches.
  if (cached && cached.ino === stat.ino && size > cached.offset && cached.offset > 0) {
    const checkLen = cached.tail.length;
    const delta = size - cached.offset;
    const buf = Buffer.allocUnsafe(checkLen + delta);
    let matched = false;
    let fdStat: BigIntStats | undefined;
    try {
      const fd = openSync(target, "r");
      try {
        fdStat = fstatSync(fd, { bigint: true });
        if (fdStat.ino === cached.ino && Number(fdStat.size) === size) {
          let readTotal = 0;
          const start = cached.offset - checkLen;
          while (readTotal < buf.length) {
            const n = readSync(fd, buf, readTotal, buf.length - readTotal, start + readTotal);
            if (n === 0) break;
            readTotal += n;
          }
          matched = readTotal === buf.length && buf.subarray(0, checkLen).equals(cached.tail);
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      chatFileCache.delete(cacheKey);
      return undefined;
    }
    if (matched && fdStat) {
      return foldChunkState(target, cacheKey, id, fdStat, buf, checkLen, cached.offset, cached, true);
    }
  }

  // Cold, truncated, or rewritten file: read the whole file once and repopulate the cache.
  let buf: Buffer;
  let fdStat: BigIntStats;
  try {
    const fd = openSync(target, "r");
    try {
      buf = readFileSync(fd);
      fdStat = fstatSync(fd, { bigint: true });
    } finally {
      closeSync(fd);
    }
  } catch {
    chatFileCache.delete(cacheKey);
    return undefined;
  }
  const state: ParsedChatState = { meta: {}, items: new Map(), turns: new Map(), updatedAt: "" };
  return foldChunkState(target, cacheKey, id, fdStat, buf, 0, 0, state, buf.length === Number(fdStat.size));
}

/** Reads a chat back. A line that isn't JSON (a write cut short) is skipped; a newer format is refused. */
export function readChat(project: string, id: string): StoredChat | undefined {
  const state = readChatState(project, id);
  return state ? toStoredChat(id, state) : undefined;
}

/** Removes a chat's record and its attached files folder when no surviving branch still references it. */
export function deleteChat(project: string, id: string): void {
  if (!/^[a-z0-9]+$/.test(id)) return;
  const target = file(project, id);
  const cacheKey = path.resolve(target);
  chatFileCache.delete(cacheKey);
  chatSummaryCache.delete(cacheKey);
  chatUsageCache.delete(cacheKey);
  rmSync(target, { force: true });
  const folder = path.join(project, CHATS_FOLDER);
  const posixFolder = CHATS_FOLDER.split(path.sep).join("/");
  const needlePosix = `${posixFolder}/${id}/`;
  const needleWin = `${posixFolder.replaceAll("/", "\\\\")}\\\\${id}\\\\`;
  let referenced = false;
  try {
    for (const name of readdirSync(folder)) {
      if (!name.endsWith(".jsonl")) continue;
      const text = readFileSync(path.join(folder, name), "utf8");
      if (text.includes(needlePosix) || text.includes(needleWin)) {
        referenced = true;
        break;
      }
    }
  } catch {
    // If the chats folder can't be scanned, keep the attachment folder safe.
    referenced = true;
  }
  if (!referenced) rmSync(path.join(folder, id), { recursive: true, force: true });
}

/**
 * Reads a lightweight projection of a chat without thrashing `chatFileCache`: active chats already in `chatFileCache`
 * use its incremental-append path, while cold chats use their own bounded stat-validated projection cache.
 */
function readChatProjection<TCached extends { sig: string }, TResult>(
  project: string,
  id: string,
  cache: BoundedLru<TCached>,
  fromState: (id: string, state: ParsedChatState) => TResult | undefined,
  fromCached: (cached: TCached) => TResult,
  parseCold: (id: string, text: string, sig: string) => TCached | undefined,
): TResult | undefined {
  const target = file(project, id);
  const cacheKey = path.resolve(target);
  if (chatFileCache.get(cacheKey)) {
    const state = readChatState(project, id);
    if (!state) cache.delete(cacheKey);
    return state ? fromState(id, state) : undefined;
  }
  let stat: BigIntStats;
  try {
    stat = statSync(target, { bigint: true });
  } catch {
    cache.delete(cacheKey);
    return undefined;
  }
  const sig = statSig(stat);
  const hit = cache.get(cacheKey);
  if (hit && hit.sig === sig) {
    cache.touch(cacheKey, hit);
    return fromCached(hit);
  }
  let buf: Buffer;
  let fdStat: BigIntStats;
  try {
    const fd = openSync(target, "r");
    try {
      buf = readFileSync(fd);
      fdStat = fstatSync(fd, { bigint: true });
    } finally {
      closeSync(fd);
    }
  } catch {
    cache.delete(cacheKey);
    return undefined;
  }
  const parsed = parseCold(id, buf.toString("utf8"), statSig(fdStat));
  if (!parsed) {
    cache.delete(cacheKey);
    return undefined;
  }
  if (buf.length === Number(fdStat.size)) cache.set(cacheKey, parsed);
  else cache.delete(cacheKey);
  return fromCached(parsed);
}

export function readChatSummary(project: string, id: string): ChatMetaSummary | undefined {
  return readChatProjection(
    project,
    id,
    chatSummaryCache,
    toMetaSummary,
    (entry) => ({ meta: cloneMeta(entry.meta), updatedAt: entry.updatedAt }),
    (chatId, text, sig) => {
      const entry: { meta: Partial<ChatMeta>; updatedAt: string; lastItemId?: string; lastItemAt?: string; itemIds: Set<string> } = { meta: {}, updatedAt: "", itemIds: new Set() };
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try { applySummaryRecord(chatId, JSON.parse(line) as ChatRecord, entry); } catch { continue; }
      }
      return isValidMeta(chatId, entry.meta) ? { sig, ...entry, meta: entry.meta } : undefined;
    },
  );
}

function readChatUsageView(project: string, id: string): ChatUsageView | undefined {
  return readChatProjection(
    project,
    id,
    chatUsageCache,
    toUsageView,
    (entry) => ({
      agent: entry.meta.agent,
      ...(entry.meta.model ? { model: entry.meta.model } : {}),
      updatedAt: entry.updatedAt,
      items: Array.from(entry.items.values(), cloneUsageItem),
    }),
    (chatId, text, sig) => {
      const entry: { meta: Partial<ChatMeta>; items: Map<string, ChatUsageItem>; lastItemId?: string; updatedAt: string } = { meta: {}, items: new Map(), updatedAt: "" };
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try { applyUsageRecord(chatId, JSON.parse(line) as ChatRecord, entry); } catch { continue; }
      }
      return isValidMeta(chatId, entry.meta) ? { sig, ...entry, meta: entry.meta } : undefined;
    },
  );
}

/** Chat ids saved under `project`'s chats folder, without reading or parsing their transcripts. */
export function listChatIds(project: string): string[] {
  let names: string[];
  try {
    names = readdirSync(path.join(project, CHATS_FOLDER));
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of names) {
    if (name.endsWith(".jsonl")) ids.push(name.slice(0, -".jsonl".length));
  }
  return ids;
}

function listProjectChats<T extends { updatedAt: string }>(project: string, read: (project: string, id: string) => T | undefined): T[] {
  const chats: T[] = [];
  for (const id of listChatIds(project)) {
    const chat = read(project, id);
    if (chat !== undefined) chats.push(chat);
  }
  return chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Every chat's metadata in the project, newest activity first, without cloning transcripts or thrashing `chatFileCache`. */
export function listChatSummaries(project: string): ChatMetaSummary[] {
  return listProjectChats(project, readChatSummary);
}

/** Lightweight copied projection of chat timing/usage items, without cloning full transcripts or thrashing `chatFileCache`. */
export function listChatUsageViews(project: string): ChatUsageView[] {
  return listProjectChats(project, readChatUsageView);
}

/** Every chat in the project, newest activity first. */
export function listChats(project: string): StoredChat[] {
  return listProjectChats(project, readChat);
}

/** How much of the conversation a new session is told when it can't carry on in the agent's own. */
const HANDOFF_CHARS = 30_000;
const MAX_HANDOFF_PLAN = 6_000;
const MAX_HANDOFF_DETAIL = 240;
const MAX_HANDOFF_FILES = 50;
const MAX_HANDOFF_FAILURES = 10;

/** Truncates `text` cleanly without splitting a UTF-16 surrogate pair. */
function boundedText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = Math.max(0, limit - 1);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return `${text.slice(0, end)}…`;
}

function toolFailureKey(item: ChatItem & { kind: "tool" }): string {
  return item.step ? `${item.step.action}\0${item.step.server ?? ""}\0${item.step.name ?? ""}\0${item.step.target ?? item.title}` : item.title;
}

/**
 * What a session that starts without the conversation is told of it, after the person's message: `why` it starts
 * without it, whole recent messages oldest-first (never slicing mid-message), structured key context (latest plan,
 * answered questions, unresolved failed steps, stop/error reason, and modified files), then `files`.
 */
export function handoffOf(
  items: ChatItem[],
  why: string,
  files: string,
  who: (item: ChatItem) => string = () => "You",
  what = "What was said before this message",
  budget = HANDOFF_CHARS,
): string {
  const facts: string[] = [];

  const latestPlan = items.findLast((item) => item.kind === "plan" && item.text.trim());
  if (latestPlan && latestPlan.kind === "plan") {
    const planText = boundedText(latestPlan.text.trim(), MAX_HANDOFF_PLAN);
    facts.push(`- Latest proposed plan:\n${planText.split("\n").map((line) => `  ${line}`).join("\n")}`);
  }

  const qaLines: string[] = [];
  for (const item of items) {
    if (item.kind !== "questions" || !item.answers) continue;
    for (const question of item.questions) {
      const picked = item.answers[question.id];
      if (picked?.length) qaLines.push(`  - ${question.question}: ${picked.join(", ")}`);
    }
  }
  if (qaLines.length) facts.push(`- Answered questions:\n${qaLines.join("\n")}`);

  const unresolved = new Map<string, ChatItem & { kind: "tool" }>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const key = toolFailureKey(item);
    if (item.status === "failed") {
      unresolved.delete(key);
      unresolved.set(key, item);
    } else if (item.status === "done") {
      unresolved.delete(key);
    }
  }
  const failedSteps = [...unresolved.values()].slice(-MAX_HANDOFF_FAILURES);
  if (failedSteps.length) {
    const lines = failedSteps.map((step) => {
      const detail = step.detail?.replace(/\s+/g, " ").trim();
      return `  - ${step.title}${detail ? `: ${boundedText(detail, MAX_HANDOFF_DETAIL)}` : ""}`;
    });
    facts.push(`- Unresolved failed steps:\n${lines.join("\n")}`);
  }

  const lastUser = items.findLastIndex((item) => item.kind === "user");
  const tailItems = lastUser >= 0 ? items.slice(lastUser + 1) : items;
  const endNote = tailItems.findLast(
    (item): item is ChatItem & { kind: "note" } =>
      item.kind === "note" && (item.about === "stopped" || item.about === "limit" || item.about === "error" || item.about === "signedOut"),
  );
  if (endNote) {
    const reason =
      endNote.about === "stopped"
        ? "stopped by user"
        : endNote.about === "limit"
          ? "usage limit reached"
          : endNote.about === "signedOut"
            ? "agent signed out"
            : "error";
    const detail = endNote.text.replace(/\s+/g, " ").trim();
    facts.push(`- Last turn ended early (${reason})${detail && detail !== "Stopped." ? `: ${boundedText(detail, MAX_HANDOFF_DETAIL)}` : ""}`);
  }

  if (!/\bFiles changed\b/i.test(files)) {
    const modified = [
      ...new Set(
        items.flatMap((item) =>
          item.kind === "changes" && !item.undone ? item.files.flatMap((entry) => (entry.from ? [entry.from, entry.path] : [entry.path])) : [],
        ),
      ),
    ];
    if (modified.length) {
      facts.push(
        `- Modified files: ${modified.slice(0, MAX_HANDOFF_FILES).join(", ")}${modified.length > MAX_HANDOFF_FILES ? `, and ${modified.length - MAX_HANDOFF_FILES} more` : ""}`,
      );
    }
  }

  const factsLimit = Math.max(400, Math.floor(budget / 2));
  let factsBlock = facts.length ? `Key context from earlier turns:\n${facts.join("\n")}` : "";
  if (factsBlock.length > factsLimit) factsBlock = boundedText(factsBlock, factsLimit);

  const messages = items.flatMap((item) =>
    item.kind === "user"
      ? [`Person: ${item.text}`]
      : item.kind === "agent" && item.text.trim()
        ? [`${who(item)}: ${item.text}`]
        : [],
  );
  const header = `\n\n(${why}. ${what}, oldest first:`;
  const footer = `${factsBlock ? `\n\n${factsBlock}` : ""}\n\n${files})`;
  const messageBudget = Math.max(200, budget - header.length - footer.length - 2);
  const kept: string[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const entry = messages[index]!;
    const sep = kept.length ? 2 : 0;
    const omissionReserve = index > 0 ? `[${index} earlier ${index === 1 ? "message" : "messages"} omitted]\n\n`.length : 0;
    if (used + sep + entry.length + omissionReserve <= messageBudget) {
      kept.push(entry);
      used += sep + entry.length;
    } else {
      break;
    }
  }
  kept.reverse();
  const omitted = messages.length - kept.length;
  let said: string;
  if (!kept.length && messages.length) {
    const notice = messages.length > 1 ? `[${messages.length - 1} earlier ${messages.length - 1 === 1 ? "message" : "messages"} omitted]\n\n` : "";
    said = notice + boundedText(messages.at(-1)!, Math.max(80, messageBudget - notice.length));
  } else {
    const notice = omitted > 0 ? `[${omitted} earlier ${omitted === 1 ? "message" : "messages"} omitted]\n\n` : "";
    said = notice + kept.join("\n\n");
  }
  return `${header}${said ? `\n\n${said}` : ""}${footer}`;
}

/** Redacts credentials, tokens, and URL userinfo from diagnostic text and caps its length cleanly. */
export function redactDiagnosticText(value: unknown, maxLength = 1_000, extraSecrets: readonly string[] = []): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return undefined;
  return boundedText(redactSecrets(trimmed, { known: extraSecrets, replacement: "[redacted]", minKnownLength: 3 }), maxLength);
}

/** Sanitizes a proxy URL down to `scheme://host[:port]` with all credentials, paths, and queries removed. */
export function sanitizeProxyHost(raw: string | undefined): string | undefined {
  const candidate = raw ? normalizeProxyUrl(raw) : "";
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host) return undefined;
    return boundedText(`${url.protocol}//${url.host}`, 120);
  } catch {
    return undefined;
  }
}

/** Extracts bounded HTTP status, request ID, and error code hints from an agent error string. */
export function extractDiagnosticsFromText(text: string): Partial<ChatErrorDiagnostics> {
  const out: Partial<ChatErrorDiagnostics> = {};
  const statusMatch =
    /\b(?:HTTP|status(?:[\s_-]*code)?)["']?\s*[:=]?\s*["']?([45]\d\d)\b/i.exec(text) ??
    /(?:^|\()([45]\d\d)(?:\)|:|\s)/.exec(text.trim());
  if (statusMatch) {
    const parsed = Number(statusMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) out.status = parsed;
  }
  // Parse an embedded JSON error payload (e.g. `422: {"message":"...","type":"gateway_error","code":"gateway_model_group_unavailable"}`).
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as {
        status?: unknown;
        code?: unknown;
        type?: unknown;
        request_id?: unknown;
        requestId?: unknown;
        error?: { code?: unknown; type?: unknown; request_id?: unknown; requestId?: unknown };
      };
      const inner = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
      if (out.status === undefined && typeof parsed?.status === "number" && Number.isInteger(parsed.status) && parsed.status >= 100 && parsed.status <= 599) {
        out.status = parsed.status;
      }
      const jsonReq = inner?.request_id ?? inner?.requestId ?? parsed?.request_id ?? parsed?.requestId;
      if (typeof jsonReq === "string" && /^[A-Za-z0-9_.:-]{4,120}$/.test(jsonReq)) out.requestId = jsonReq;
      const jsonCode = typeof inner?.code === "string" && inner.code.trim() ? inner.code.trim() : typeof inner?.type === "string" && inner.type.trim() && inner.type !== "error" ? inner.type.trim() : undefined;
      if (jsonCode && /^[A-Za-z0-9_.:-]{2,80}$/.test(jsonCode)) out.code = jsonCode;
    } catch {
      // Not valid JSON; fall back to regex hints below.
    }
  }
  if (!out.requestId) {
    const reqMatch =
      /\b(?:x-request-id|request[_ -]?id|anthropic-request-id|cf-ray)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]{4,120})/i.exec(text) ??
      /\b(req_[A-Za-z0-9_-]{6,80})\b/.exec(text);
    if (reqMatch?.[1]) out.requestId = reqMatch[1].replace(/[.,;)\]}'"]+$/, "");
  }
  if (!out.code) {
    const codeMatch =
      /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|EHOSTUNREACH|ERR_[A-Z0-9_]{3,60}|gateway_model_group_unavailable|gateway_error|rate_limit_exceeded|rate_limit_error|insufficient_quota|insufficient_user_quota|context_length_exceeded|overloaded_error|authentication_error|invalid_api_key|invalid_request_error|permission_error|subscription_required|subscription_model_unavailable|unprocessable_entity|api_error)\b/.exec(text);
    if (codeMatch?.[1]) out.code = codeMatch[1];
  }
  return out;
}

/** Normalizes, bounds, and redacts structured chat error diagnostics so secrets never reach transcripts or UI. */
export function sanitizeDiagnostics(
  input: ChatErrorDiagnostics | undefined,
  extraSecrets: readonly string[] = [],
): ChatErrorDiagnostics | undefined {
  if (!input) return undefined;
  const out: ChatErrorDiagnostics = {};
  if (typeof input.status === "number" && Number.isInteger(input.status) && input.status >= 100 && input.status <= 599) {
    out.status = input.status;
  }
  const provider = redactDiagnosticText(input.provider, 80, extraSecrets);
  if (provider) out.provider = provider;
  const model = redactDiagnosticText(input.model, 120, extraSecrets);
  if (model) out.model = model;
  const requestId = redactDiagnosticText(input.requestId, 120, extraSecrets);
  if (requestId) out.requestId = requestId;
  const proxy = sanitizeProxyHost(input.proxy);
  if (proxy) out.proxy = proxy;
  if (typeof input.retries === "number" && Number.isInteger(input.retries) && input.retries > 0) {
    out.retries = input.retries;
  }
  const code = redactDiagnosticText(input.code, 80, extraSecrets);
  if (code) out.code = code;
  const detail = redactDiagnosticText(input.detail, 1_000, extraSecrets);
  if (detail) out.detail = detail;
  return Object.keys(out).length ? out : undefined;
}
