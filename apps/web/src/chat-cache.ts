// Shared in-memory SWR cache for project chat lists, last-opened chat per scope, and recent conversation snapshots.
// Kept React-free so both the main-bundle project rail (`project-list.tsx`) and the lazy workspace (`pages/chat.tsx`)
// share one cache, one list loader, and one SSE invalidation path without pulling the chat UI into the initial bundle.
import type { EngineClient } from "@omg/client";
import type { ChatChangedEvent, ChatItem, ChatItemEvent, ChatLater, ChatLaterEvent, ChatPermissionMode, ChatQueued, ChatQueueEvent, ChatStatus, ChatStatusEvent, ChatSummary, EngineEvent } from "@omg/protocol";
import { onNewEvents, onResync, projectClient } from "./engine.ts";

export interface ChatAgentInfo {
  name: string;
  title: string;
  /** Whether its program is on this computer; the engine looks each time it lists chats. */
  installed: boolean;
  /** The one new chats use when no model chosen lately is ready: the first installed and signed in, Pi last. */
  default?: boolean;
  install?: { command: string; url: string; signIn: string };
  /** A message sent now goes into the turn running rather than stopping it. */
  steers?: boolean;
  /** It has a plan mode (`chat_send --plan`). */
  plans?: boolean;
  /** What it needs before its own models answer: signing in to its program, or a language model's key (Pi). */
  needs?: "signIn" | "key";
  /** Left out of the pickers (Settings › Agent, chat.hidden); a chat already on it keeps it. */
  hidden?: boolean;
}

export interface ChatListCacheEntry {
  chats: ChatSummary[];
  agents?: ChatAgentInfo[];
  defaultPermission?: ChatPermissionMode;
  at: number;
}

export interface ChatSnapshot {
  chat?: ChatSummary;
  items: ChatItem[];
  status: ChatStatus;
  queued: ChatQueued[];
  later: ChatLater[];
  eventVersion: number;
  at: number;
}

interface PendingListLoad {
  seq: number;
  client: EngineClient;
  resyncGen: number;
  agentGen: number;
  project: string;
  panel: string | undefined;
  ops: Array<(list: ChatSummary[]) => ChatSummary[]>;
  promise: Promise<ChatListCacheEntry>;
}

const MAX_LIST_SCOPES = 40;
const MAX_SNAPSHOTS = 24;
const MAX_PREFETCH_CONCURRENCY = 2;
const DEFAULT_LIST_TTL_MS = 30_000;
const PREFETCH_FRESH_MS = 15_000;
const PREFETCH_HOVER_MS = 120;

export const chatScopeKey = (root: string, panel?: string): string => (panel ? `${root}\0${panel}` : root);
export const chatSnapshotKey = (root: string, chatId: string, panel?: string): string => `${chatScopeKey(root, panel)}\0${chatId}`;
const chatEventKey = (root: string, chatId: string): string => `${root}\0${chatId}`;

const listCache = new Map<string, ChatListCacheEntry>();
const loadingLists = new Map<string, Set<PendingListLoad>>();
const committedListSeq = new Map<string, number>();
const listListeners = new Set<(projectRoot?: string) => void>();

const lastChatByScope = new Map<string, string>();
const snapshotCache = new Map<string, ChatSnapshot>();
const chatEventVersion = new Map<string, number>();
const inFlightPrefetches = new Map<string, Promise<void>>();

let lastAgents: { agents: ChatAgentInfo[]; defaultPermission?: ChatPermissionMode } | undefined;
let resyncGen = 0;
let agentGen = 0;
let listLoadSeq = 0;
let prefetchHoverTimer: ReturnType<typeof setTimeout> | undefined;
let watching = false;

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function bumpVersion(map: Map<string, number>, key: string, limit: number): number {
  const next = (map.get(key) ?? 0) + 1;
  touchLru(map, key, next, limit);
  return next;
}

function scopeMatchesProject(scope: string, project: string): boolean {
  return scope === project || scope.startsWith(`${project}\0`);
}

function snapshotMatchesChat(key: string, project: string, chatId: string): boolean {
  return scopeMatchesProject(key, project) && key.endsWith(`\0${chatId}`);
}

function hasRelevantList(project: string): boolean {
  for (const key of listCache.keys()) if (scopeMatchesProject(key, project)) return true;
  for (const key of loadingLists.keys()) if (scopeMatchesProject(key, project)) return true;
  return false;
}

function pushInFlightListOp(project: string, panel: string | undefined | "all", op: (list: ChatSummary[]) => ChatSummary[]): void {
  for (const group of loadingLists.values()) {
    for (const pending of group) {
      if (pending.project !== project) continue;
      if (panel !== "all" && pending.panel !== panel) continue;
      pending.ops.push(op);
    }
  }
}

function notifyListListeners(project?: string): void {
  for (const listener of listListeners) listener(project);
}

/** Replaces or removes the optional `queued` list on a `ChatSummary`. */
export function withChatQueue(chat: ChatSummary, queued: ChatQueued[]): ChatSummary {
  if (queued.length) return { ...chat, queued };
  const { queued: _dropped, ...rest } = chat;
  return rest;
}

/** Applies authoritative `ChatSummary` metadata from `chat.changed` onto an existing entry, clearing omitted optional fields while preserving live status/queue/timestamps. */
export function mergeChatSummary(existing: ChatSummary, summary: ChatSummary): ChatSummary {
  const {
    model: _model,
    effort: _effort,
    speed: _speed,
    auto: _auto,
    permission: _permission,
    parent: _parent,
    archivedAt: _archivedAt,
    ...rest
  } = existing;
  return {
    ...rest,
    agent: summary.agent,
    title: summary.title,
    ...(summary.model !== undefined ? { model: summary.model } : {}),
    ...(summary.effort !== undefined ? { effort: summary.effort } : {}),
    ...(summary.speed !== undefined ? { speed: summary.speed } : {}),
    ...(summary.auto !== undefined ? { auto: summary.auto } : {}),
    ...(summary.permission !== undefined ? { permission: summary.permission } : {}),
    ...(summary.parent !== undefined ? { parent: summary.parent } : {}),
    ...(summary.archivedAt !== undefined ? { archivedAt: summary.archivedAt } : {}),
  };
}

/** Inserts a newly created chat into the cache without overwriting a fresher entry already delivered over SSE. */
export function seedStartedChat(root: string, summary: ChatSummary): void {
  ensureWatcher();
  const targetPanel = summary.panel ?? undefined;
  const targetScope = chatScopeKey(root, targetPanel);
  const insertIfMissing = (list: ChatSummary[]) =>
    list.some((each) => each.id === summary.id) ? list : [summary, ...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  pushInFlightListOp(root, targetPanel, insertIfMissing);
  const existing = listCache.get(targetScope);
  if (existing) {
    const nextChats = insertIfMissing(existing.chats);
    if (nextChats !== existing.chats) {
      listCache.set(targetScope, { ...existing, chats: nextChats });
      notifyListListeners(root);
    }
  }
}

/** Handles one engine SSE event to keep cached chat lists, snapshots, and agent readiness coherent. */
export function applyChatCacheEvent(event: Pick<EngineEvent, "type" | "data">): void {
  if (event.type === "plugin.changed" || event.type === "providers.changed" || event.type === "account.changed") {
    agentGen += 1;
    lastAgents = undefined;
    for (const [scope, entry] of listCache.entries()) {
      if (entry.agents !== undefined || entry.defaultPermission !== undefined) {
        listCache.set(scope, { chats: entry.chats, at: entry.at });
      }
    }
    return;
  }
  if (!event.type.startsWith("chat.")) return;
  const data = event.data as { project?: string; chat?: string };
  const project = data.project;
  const chatId = data.chat;
  if (!project) return;

  if (chatId) bumpVersion(chatEventVersion, chatEventKey(project, chatId), MAX_SNAPSHOTS * 8);

  if (event.type === "chat.changed") {
    const { summary } = event.data as ChatChangedEvent;
    const hadRelevant = hasRelevantList(project);
    if (!summary || summary.archivedAt) {
      if (chatId) {
        const remove = (list: ChatSummary[]) => list.filter((each) => each.id !== chatId);
        pushInFlightListOp(project, "all", remove);
        for (const key of snapshotCache.keys()) {
          if (snapshotMatchesChat(key, project, chatId)) snapshotCache.delete(key);
        }
        for (const [scope, lastId] of lastChatByScope.entries()) {
          if (scopeMatchesProject(scope, project) && lastId === chatId) lastChatByScope.delete(scope);
        }
        for (const [scope, entry] of listCache.entries()) {
          if (!scopeMatchesProject(scope, project)) continue;
          const filtered = remove(entry.chats);
          if (filtered.length !== entry.chats.length) listCache.set(scope, { ...entry, chats: filtered });
        }
      }
    } else {
      const targetPanel = summary.panel ?? undefined;
      const targetScope = chatScopeKey(project, targetPanel);
      const upsertSummary = (list: ChatSummary[]) =>
        list.some((each) => each.id === summary.id)
          ? list.map((each) => (each.id === summary.id ? mergeChatSummary(each, summary) : each))
          : [summary, ...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      pushInFlightListOp(project, targetPanel, upsertSummary);
      const existing = listCache.get(targetScope);
      if (existing) listCache.set(targetScope, { ...existing, chats: upsertSummary(existing.chats) });
      const snapKey = chatSnapshotKey(project, summary.id, targetPanel);
      const snap = snapshotCache.get(snapKey);
      if (snap) {
        snapshotCache.set(snapKey, {
          ...snap,
          chat: snap.chat ? mergeChatSummary(snap.chat, summary) : summary,
        });
      }
    }
    if (hadRelevant) notifyListListeners(project);
    return;
  }

  if (event.type === "chat.status") {
    const { status } = event.data as ChatStatusEvent;
    const hadRelevant = hasRelevantList(project);
    if (chatId) {
      const applyStatus = (list: ChatSummary[]) => {
        let changed = false;
        const next = list.map((each) => {
          if (each.id !== chatId || each.status === status) return each;
          changed = true;
          return { ...each, status };
        });
        return changed ? next : list;
      };
      pushInFlightListOp(project, "all", applyStatus);
      for (const [scope, entry] of listCache.entries()) {
        if (!scopeMatchesProject(scope, project)) continue;
        const nextChats = applyStatus(entry.chats);
        if (nextChats !== entry.chats) listCache.set(scope, { ...entry, chats: nextChats });
      }
      for (const [key, snap] of snapshotCache.entries()) {
        if (!snapshotMatchesChat(key, project, chatId)) continue;
        if (snap.status !== status) {
          snapshotCache.set(key, { ...snap, status, ...(snap.chat ? { chat: { ...snap.chat, status } } : {}) });
        }
      }
    }
    if (hadRelevant) notifyListListeners(project);
    return;
  }

  if (event.type === "chat.queue" && chatId) {
    const { queued } = event.data as ChatQueueEvent;
    const applyQueue = (list: ChatSummary[]) => {
      let changed = false;
      const next = list.map((each) => {
        if (each.id !== chatId) return each;
        changed = true;
        return withChatQueue(each, queued);
      });
      return changed ? next : list;
    };
    pushInFlightListOp(project, "all", applyQueue);
    for (const [scope, entry] of listCache.entries()) {
      if (!scopeMatchesProject(scope, project)) continue;
      const nextChats = applyQueue(entry.chats);
      if (nextChats !== entry.chats) listCache.set(scope, { ...entry, chats: nextChats });
    }
    for (const [key, snap] of snapshotCache.entries()) {
      if (!snapshotMatchesChat(key, project, chatId)) continue;
      const nextChat = snap.chat ? withChatQueue(snap.chat, queued) : undefined;
      snapshotCache.set(key, { ...snap, queued, ...(nextChat ? { chat: nextChat } : {}) });
    }
    return;
  }

  if (event.type === "chat.later" && chatId) {
    const { later } = event.data as ChatLaterEvent;
    for (const [key, snap] of snapshotCache.entries()) {
      if (!snapshotMatchesChat(key, project, chatId)) continue;
      snapshotCache.set(key, { ...snap, later });
    }
    return;
  }

  if (event.type === "chat.item" && chatId) {
    const { item } = event.data as ChatItemEvent;
    const hadRelevant = hasRelevantList(project);
    const applyItem = (list: ChatSummary[]) => {
      let changed = false;
      const next = list.map((each) => {
        if (each.id !== chatId) return each;
        const nextTitle = each.title || (item.kind === "user" ? item.text : "");
        if (each.title === nextTitle && each.updatedAt === item.at) return each;
        changed = true;
        return { ...each, title: nextTitle, updatedAt: item.at };
      });
      return changed ? next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : list;
    };
    pushInFlightListOp(project, "all", applyItem);
    // Drop cached snapshots for this chat so inactive chats never flash stale messages; an active chat refreshes its own snapshot on commit.
    for (const key of snapshotCache.keys()) {
      if (snapshotMatchesChat(key, project, chatId)) snapshotCache.delete(key);
    }
    for (const [scope, entry] of listCache.entries()) {
      if (!scopeMatchesProject(scope, project)) continue;
      if (!entry.chats.some((each) => each.id === chatId)) {
        // A chat created elsewhere (CLI or another device) may belong to this scope; drop so the next read refreshes.
        listCache.delete(scope);
        continue;
      }
      const nextChats = applyItem(entry.chats);
      if (nextChats !== entry.chats) listCache.set(scope, { ...entry, chats: nextChats });
    }
    if (hadRelevant) notifyListListeners(project);
  }
}

/** Clears volatile caches on SSE resync/reconnect while preserving `lastChatByScope` so active selection stays stable. */
export function resetChatCachesOnResync(): void {
  resyncGen += 1;
  agentGen += 1;
  listCache.clear();
  snapshotCache.clear();
  lastAgents = undefined;
  for (const key of inFlightPrefetches.keys()) {
    const parts = key.split("\0");
    if (parts.length >= 2) bumpVersion(chatEventVersion, chatEventKey(parts[0]!, parts.at(-1)!), MAX_SNAPSHOTS * 8);
  }
  notifyListListeners(undefined);
}

function ensureWatcher(): void {
  if (watching) return;
  watching = true;
  onNewEvents(applyChatCacheEvent);
  onResync(resetChatCachesOnResync);
}

/** Reads the cached chat list for `(root, panel)`. Pass `maxAgeMs` to enforce a freshness TTL (used by the hover popover). */
export function cachedChatList(root: string, panel?: string, maxAgeMs?: number): ChatListCacheEntry | undefined {
  ensureWatcher();
  const key = chatScopeKey(root, panel);
  const entry = listCache.get(key);
  if (!entry) return undefined;
  if (maxAgeMs !== undefined && Date.now() - entry.at >= maxAgeMs) {
    listCache.delete(key);
    return undefined;
  }
  touchLru(listCache, key, entry, MAX_LIST_SCOPES);
  return entry;
}

/** Records the authoritative chat list for `(root, panel)` and (when present) updates shared global agent readiness. */
export function rememberChatList(
  root: string,
  panel: string | undefined,
  chats: ChatSummary[],
  meta?: { agents?: ChatAgentInfo[]; defaultPermission?: ChatPermissionMode },
): ChatListCacheEntry {
  ensureWatcher();
  const key = chatScopeKey(root, panel);
  const prev = listCache.get(key);
  const agents = meta?.agents ?? prev?.agents;
  const defaultPermission = meta?.defaultPermission ?? prev?.defaultPermission;
  const entry: ChatListCacheEntry = {
    chats,
    ...(agents ? { agents } : {}),
    ...(defaultPermission ? { defaultPermission } : {}),
    at: Date.now(),
  };
  touchLru(listCache, key, entry, MAX_LIST_SCOPES);
  if (meta?.agents) {
    lastAgents = { agents: meta.agents, ...(defaultPermission ? { defaultPermission } : {}) };
  }
  return entry;
}

/** Returns the most recently seen agent readiness across projects, for flicker-free cross-project navigation. */
export function cachedLastAgents(): { agents: ChatAgentInfo[]; defaultPermission?: ChatPermissionMode } | undefined {
  ensureWatcher();
  return lastAgents;
}

/** Subscribes to project chat-list cache changes (`projectRoot` is undefined on global SSE resync). */
export function subscribeChatListInvalidation(listener: (projectRoot?: string) => void): () => void {
  ensureWatcher();
  listListeners.add(listener);
  return () => listListeners.delete(listener);
}

/**
 * Single authoritative, deduplicated SWR loader for `(root, panel)` chat lists.
 * Replays live SSE mutations (`chat.changed` / `chat.status` / `chat.item`) onto the server snapshot before caching
 * so late responses never resurrect archived chats or clobber newer titles/statuses.
 */
export function loadProjectChatList(
  root: string,
  panel?: string,
  options: { client?: EngineClient; ttlMs?: number; force?: boolean } = {},
): Promise<ChatListCacheEntry> {
  ensureWatcher();
  const ttlMs = options.ttlMs ?? DEFAULT_LIST_TTL_MS;
  if (!options.force) {
    const cached = cachedChatList(root, panel, ttlMs);
    if (cached) return Promise.resolve(cached);
  }
  const key = chatScopeKey(root, panel);
  const startResync = resyncGen;
  const client = options.client ?? projectClient(root);
  const group = loadingLists.get(key);
  if (group) {
    for (const pending of group) {
      if (pending.resyncGen === startResync && pending.client === client) return pending.promise;
    }
  }

  const startAgentGen = agentGen;
  const seq = ++listLoadSeq;
  const ops: Array<(list: ChatSummary[]) => ChatSummary[]> = [];
  const load: PendingListLoad = {
    seq,
    client,
    resyncGen: startResync,
    agentGen: startAgentGen,
    project: root,
    panel,
    ops,
    promise: client
      .run("chats", panel ? { panel } : {})
      .then((result) => {
        const data = result.data as { chats?: ChatSummary[]; agents?: ChatAgentInfo[]; defaultPermission?: ChatPermissionMode };
        let merged = (data.chats ?? []).filter((chat) => !chat.archivedAt && (chat.panel ?? undefined) === panel);
        for (const apply of ops) merged = apply(merged);
        merged.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const agentsFresh = agentGen === startAgentGen;
        const meta = agentsFresh
          ? {
              ...(data.agents ? { agents: data.agents } : {}),
              ...(data.defaultPermission ? { defaultPermission: data.defaultPermission } : {}),
            }
          : undefined;
        // If an SSE resync happened mid-flight or a newer load already committed, do not overwrite the fresher cache.
        if (resyncGen !== startResync || seq < (committedListSeq.get(key) ?? 0)) {
          return { chats: merged, ...meta, at: Date.now() };
        }
        committedListSeq.set(key, seq);
        return rememberChatList(root, panel, merged, meta);
      })
      .finally(() => {
        const active = loadingLists.get(key);
        if (!active) return;
        active.delete(load);
        if (active.size === 0) loadingLists.delete(key);
      }),
  };
  if (group) group.add(load);
  else loadingLists.set(key, new Set([load]));
  return load.promise;
}

export function lastChatId(root: string, panel?: string): string | undefined {
  ensureWatcher();
  const key = chatScopeKey(root, panel);
  const id = lastChatByScope.get(key);
  if (id === undefined) return undefined;
  touchLru(lastChatByScope, key, id, MAX_LIST_SCOPES);
  return id;
}

export function rememberLastChatId(root: string, chatId: string, panel?: string): void {
  ensureWatcher();
  touchLru(lastChatByScope, chatScopeKey(root, panel), chatId, MAX_LIST_SCOPES);
}

export function cachedChatSnapshot(root: string, chatId: string, panel?: string): ChatSnapshot | undefined {
  ensureWatcher();
  const key = chatSnapshotKey(root, chatId, panel);
  const snap = snapshotCache.get(key);
  if (!snap) return undefined;
  touchLru(snapshotCache, key, snap, MAX_SNAPSHOTS);
  return snap;
}

export function rememberChatSnapshot(root: string, chatId: string, snapshot: Omit<ChatSnapshot, "at" | "eventVersion">, panel?: string): ChatSnapshot {
  ensureWatcher();
  const entry: ChatSnapshot = {
    ...snapshot,
    eventVersion: chatEventVersion.get(chatEventKey(root, chatId)) ?? 0,
    at: Date.now(),
  };
  touchLru(snapshotCache, chatSnapshotKey(root, chatId, panel), entry, MAX_SNAPSHOTS);
  return entry;
}

export function evictChatSnapshot(root: string, chatId: string, panel?: string): void {
  ensureWatcher();
  snapshotCache.delete(chatSnapshotKey(root, chatId, panel));
  const scope = chatScopeKey(root, panel);
  if (lastChatByScope.get(scope) === chatId) lastChatByScope.delete(scope);
}

/**
 * Warms the snapshot cache for an idle, uncached conversation on hover/focus intent.
 * Guarded by concurrency limits, in-flight deduplication, scope checks, and SSE event versioning so it never stores stale data.
 */
export function prefetchChatSnapshot(
  root: string,
  chatId: string,
  panel?: string,
  fetchShow?: (chatId: string) => Promise<{ chat: ChatSummary; items: ChatItem[]; later?: ChatLater[] }>,
): void {
  ensureWatcher();
  if (!chatId) return;
  const key = chatSnapshotKey(root, chatId, panel);
  const evKey = chatEventKey(root, chatId);
  const currentVersion = chatEventVersion.get(evKey) ?? 0;
  const existing = snapshotCache.get(key);
  if (existing && existing.eventVersion === currentVersion && Date.now() - existing.at < PREFETCH_FRESH_MS) return;
  if (inFlightPrefetches.has(key) || inFlightPrefetches.size >= MAX_PREFETCH_CONCURRENCY) return;

  const run = fetchShow
    ? fetchShow(chatId)
    : projectClient(root)
        .run("chat_show", { chat: chatId })
        .then((result) => result.data as { chat: ChatSummary; items: ChatItem[]; later?: ChatLater[] });

  const task = run
    .then((data) => {
      if ((chatEventVersion.get(evKey) ?? 0) !== currentVersion) return;
      if (data.chat.archivedAt || (data.chat.panel ?? undefined) !== panel) return;
      rememberChatSnapshot(
        root,
        chatId,
        {
          chat: data.chat,
          items: data.items,
          status: data.chat.status,
          queued: data.chat.queued ?? [],
          later: data.later ?? [],
        },
        panel,
      );
    })
    .catch(() => {})
    .finally(() => {
      if (inFlightPrefetches.get(key) === task) inFlightPrefetches.delete(key);
    });
  inFlightPrefetches.set(key, task);
}

/** Cancels any pending hover/focus prefetch timer (shared across popovers since there is one active pointer/focus). */
export function cancelChatPrefetch(): void {
  clearTimeout(prefetchHoverTimer);
  prefetchHoverTimer = undefined;
}

/** Schedules a debounced hover/focus prefetch for a conversation list item. */
export function scheduleChatPrefetch(root: string, chatId: string, panel?: string): void {
  cancelChatPrefetch();
  prefetchHoverTimer = setTimeout(() => {
    prefetchHoverTimer = undefined;
    prefetchChatSnapshot(root, chatId, panel);
  }, PREFETCH_HOVER_MS);
}

/** Test-only reset to keep unit tests isolated across runs. */
export function resetAllChatCachesForTest(): void {
  cancelChatPrefetch();
  listCache.clear();
  loadingLists.clear();
  committedListSeq.clear();
  listListeners.clear();
  lastChatByScope.clear();
  snapshotCache.clear();
  chatEventVersion.clear();
  inFlightPrefetches.clear();
  lastAgents = undefined;
  resyncGen = 0;
  agentGen = 0;
  listLoadSeq = 0;
}
