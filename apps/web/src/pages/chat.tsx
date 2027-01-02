// The project page's chat with a coding agent (M6): what it says streams in, its tool calls fold into one line,
// and its questions wait as cards anyone can answer, here or on another device. Everything comes from the chat
// entries and the event stream; `omg chat` sees the same chat.
import { EngineCallError, type EngineClient } from "@omg/client";
import { DEFAULT_CHAT_PERMISSION, effectiveChatConfig, type AgentLimit, type ChatAnswer, type ChatDelegateRef, type ChatDelivery, type ChatImmediateDelivery, type ChatQuestionAnswers, type ChatChangedEvent, type ChatCommand, type ChatDeltaEvent, type ChatHelperEvent, type ChatItem, type ChatItemEvent, type ChatLater, type ChatLaterEvent, type ChatPermissionMode, type ChatQueued, type ChatQueueEvent, type ChatStatus, type ChatStatusEvent, type ChatSummary, type JobState } from "@omg/protocol";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { navigate } from "../app.tsx";
import {
  type ChatAgentInfo,
  applyChatCacheEvent,
  cachedChatList,
  cachedChatSnapshot,
  cachedLastAgents,
  evictChatSnapshot,
  lastChatId,
  loadProjectChatList,
  mergeChatSummary,
  rememberChatSnapshot,
  rememberLastChatId,
  seedStartedChat,
  withChatQueue,
} from "../chat-cache.ts";
import { useChoiceValue } from "../choices.ts";
import { isComposing } from "../keys.ts";
import { keepPermissionChoice, readPermissionChoice } from "../preferences.ts";
import { engine, engineBoot, ensureEventStream, listProjects, onNewEvents, onResync, skillCoverUrl } from "../engine.ts";
import { pathName, samePath } from "../paths.ts";
import { projectPath } from "../shell.tsx";
import { type FileDiff } from "../diff-view.tsx";
import { t, type Words, wordsIn } from "../i18n.ts";
import { ArrowDown, DangerCircle, MessageSquarePlus, RefreshCw } from "../icons.ts";
import { AgentInstall, CopyCommand } from "./parts.tsx";
import { Alert, Button, Empty, FLOATING_OVERLAY_SELECTOR, IconButton, Loading, Skeleton } from "../ui/index.ts";
import { scrollMotion } from "../ui/motion.ts";
import type { CanvasFocus } from "./canvas.tsx";
import { ChatHistory, ChatMoreMenu } from "./chat-history.tsx";
import { CHAT_SCROLL_REPIN_GAP, gapFromBottom, initialChatScrollState, interruptChatJump, onChatResize, onChatScroll, type ChatScrollMetrics } from "./chat-scroll.ts";
import { lastModel, pickerFallback, pickerModels, useAgentModels, validSpeed, type PickerModel } from "./model-picker.tsx";
import type { ProjectFileLinkController } from "../markdown.tsx";
import { Event, isEditableTarget, Thread, Question, Questions, waitsForAnswer } from "./chat-thread.tsx";
import { isLaunchHelperStep } from "./steps.ts";
import { useTextPick } from "./text-pick.tsx";
import { type Picks, type Asks, Composer } from "./chat-composer.tsx";
import { chatDraftKey, deleteChatDraft, readChatDraft, writeChatDraft } from "./chat-drafts.ts";
import type { OpenFile } from "./project.tsx";

/** True when the latest turn already carries a terminal error note (so the timeline must not duplicate it as a raw `failed` event). */
export function hasTurnErrorNote(items: readonly ChatItem[], message?: string): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "user") return false;
    if (item.kind === "note" && (item.about === "error" || item.about === "limit" || item.about === "signedOut")) {
      if (!message) return true;
      const a = item.text.trim();
      const b = message.trim();
      if (!a || !b || a === b || a.includes(b) || b.includes(a)) return true;
    }
  }
  return false;
}

/** Pending model/effort/speed/agent override chosen in the composer before its turn starts. */
type PickedSelection = { chat?: string; agent?: string; model?: string; effort?: string; speed?: string };

/** Ready, non-hidden agents offered by the model picker, putting the current chat's agent first when still visible. */
export function visiblePickerAgents<T extends { name: string; installed: boolean; hidden?: boolean }>(
  agents: readonly T[],
  chatAgent?: string,
): T[] {
  const visible = agents.filter((candidate) => candidate.installed && !candidate.hidden);
  if (!chatAgent) return visible;
  const active = visible.find((candidate) => candidate.name === chatAgent);
  return active ? [active, ...visible.filter((candidate) => candidate.name !== chatAgent)] : visible;
}

type Agent = ChatAgentInfo;

export type ChatPaneView = "error" | "loading" | "no-agent" | "pane";

/**
 * Decides what `ChatPane` renders without letting an uncached `chats` list hide an already-available transcript
 * or tear down the composer once agent readiness is known.
 */
export function resolveChatPaneView(input: {
  chatsLoaded: boolean;
  chatsCount: number;
  agentsLoaded: boolean;
  readyAgentsCount: number;
  hasTranscript: boolean;
  hasError: boolean;
}): ChatPaneView {
  if (input.hasTranscript) return "pane";
  if (!input.chatsLoaded) {
    if (input.hasError) return "error";
    return input.agentsLoaded && input.readyAgentsCount > 0 ? "pane" : "loading";
  }
  if (input.agentsLoaded && input.readyAgentsCount === 0 && input.chatsCount === 0) return "no-agent";
  return "pane";
}

export type ChatState = ReturnType<typeof useChat>;

/** `chat_instructions`' data: OhMyGame's instructions for the agent, the person's own, and what else it gets. */
export interface ChatInstructions {
  agent: string;
  instructions?: string;
  own?: string;
  skills: string[];
  mcp: string[];
}

export type ChatExportScope = "all" | "messages" | "user" | "agent";

/** `chat_export`'s data when returning content directly to a frontend. */
export interface ChatExportData {
  format: "markdown" | "json";
  scope: ChatExportScope;
  filename: string;
  mimeType: string;
  content: string;
  bytes: number;
}

/** A plugin with commands or Skills, or a Skill, that `@name` in a message tells the agent about (the engine's `chat_send`). */
export interface Mention {
  kind: "plugin" | "skill";
  name: string;
  /** Localized display title (shown in the current UI language, searched across every locale). */
  displayName?: Words;
  description?: string;
  icon?: string;
  cover?: string;
  plugin?: { slug: string; name: string; icon?: string };
  starred?: boolean;
}

/** Reads installed plugins with commands or starred Skills and enabled (or unstarred plugin) Skills, for the `@` menu in projects. */
export async function fetchMentions(client: EngineClient): Promise<Mention[]> {
  const [plugins, skills] = await Promise.all([
    client.run("plugin_list", {}),
    client.run("skill_list", {}),
  ]);
  const pluginRows = (
    plugins.data as {
      plugins: {
        name: string;
        displayName?: Words;
        description?: Words;
        icon?: string;
        disabled?: boolean;
        starred?: boolean;
        hasCommands?: boolean;
        provides?: string[];
        skills?: string[];
      }[];
    }
  ).plugins;
  const pluginByName = new Map(pluginRows.map((plugin) => [plugin.name, plugin]));
  return [
    ...pluginRows.flatMap((plugin): Mention[] => {
      if (plugin.disabled) return [];
      const hasCommands = Boolean(plugin.hasCommands);
      if (plugin.provides?.length && !hasCommands) return [];
      if (!plugin.starred && !hasCommands) return [];
      if (!hasCommands && !(plugin.skills?.length ?? 0)) return [];
      return [
        {
          kind: "plugin",
          name: plugin.name,
          ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
          ...(plugin.description ? { description: wordsIn(plugin.description) } : {}),
          ...(plugin.icon ? { icon: plugin.icon } : {}),
          ...(plugin.starred ? { starred: true } : {}),
        },
      ];
    }),
    ...(() => {
      const skillData = skills.data as {
        project?: string;
        skills: {
          name: string;
          description: string;
          displayName?: Record<string, string>;
          summary?: Record<string, string>;
          cover?: string;
          coverVersion?: string;
          scope?: string;
          plugin?: string;
          on: boolean;
          off?: string;
        }[];
      };
      return skillData.skills
        .filter((skill) => skill.on || skill.off === "unstarred" || skill.off === "on-demand")
        .map((skill): Mention => {
          const owner = skill.scope === "plugin" && skill.plugin ? pluginByName.get(skill.plugin) : undefined;
          const cover = skillCoverUrl(skill, skill.scope === "project" ? skillData.project : undefined);
          return {
            kind: "skill",
            name: skill.name,
            ...(skill.displayName ? { displayName: skill.displayName } : {}),
            description: skill.summary ? wordsIn(skill.summary) : skill.description,
            ...(cover ? { cover } : {}),
            ...(skill.scope === "plugin" && skill.plugin
              ? { plugin: { slug: skill.plugin, name: owner?.displayName ? wordsIn(owner.displayName) : skill.plugin, ...(owner?.icon ? { icon: owner.icon } : {}) } }
              : {}),
            ...(skill.on ? { starred: true } : {}),
          };
        });
    })(),
  ];
}

/** An element picked in the game preview, as the preview's bridge describes it; chat_send takes up to six. */
export interface PickedElement {
  tag: string;
  text?: string;
  selector: string;
  box: { x: number; y: number; width: number; height: number };
  page: string;
}
export const MAX_PICKS = 6;
/** `<button> "Start"`: a picked element as the chat names it, the engine's words for it. */
export const pickLabel = (pick: Pick<PickedElement, "tag" | "text">) => `<${pick.tag}>${pick.text?.trim() ? ` "${pick.text.trim()}"` : ""}`;

/** Minimum interval between live `chat.delta` flushes: leading delta flushes immediately, subsequent ones batch. */
const DELTA_THROTTLE_MS = 50;
/** Short grace window for in-flight SSE after HTTP 202 already observed persisted progress before falling back to `chat_show`. */
const PERSISTED_RESYNC_DELAY_MS = 50;
/** Bounded backoff delays (ms) when probing `GET /v1/jobs/<id>` after a 250 ms admission wait times out. */
const RECOVERY_PROBE_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 4_000, 6_000] as const;
/** Per-request deadline for a single `GET /v1/jobs/<id>` recovery probe so a stalled request never blocks retries. */
const RECOVERY_PROBE_TIMEOUT_MS = 5_000;

type EventCursor = { boot: string; id: number };
type PreAckJobState = "admitted" | "succeeded" | "cancelled" | "failed";

function maxCursor(prev: EventCursor | null | undefined, next: EventCursor): EventCursor {
  return prev && prev.boot === next.boot ? { boot: next.boot, id: Math.max(prev.id, next.id) } : next;
}

function sseNewerThanSnapshot(
  mark: EventCursor | null,
  snapshotCursor: EventCursor | undefined,
  epochChanged: boolean,
): boolean {
  if (snapshotCursor) return Boolean(mark && mark.boot === snapshotCursor.boot && mark.id > snapshotCursor.id);
  return epochChanged;
}

function rememberJobOutcome(map: Map<string, PreAckJobState>, id: string, state: PreAckJobState, limit = 64): void {
  const existing = map.get(id);
  if (state === "admitted" && existing && existing !== "admitted") return;
  map.delete(id);
  map.set(id, state);
  while (map.size > limit) map.delete(map.keys().next().value!);
}

function takeJobOutcome(map: Map<string, PreAckJobState>, id: string): PreAckJobState | undefined {
  const state = map.get(id);
  if (state !== undefined) map.delete(id);
  return state;
}

/** Distinguishes pruned/unknown job lookups (`jobs.get`) from genuine application `not_found` errors (e.g. missing attachment/document). */
function isMissingJobError(error: { code: string; message: string; next?: string }): boolean {
  return error.code === "not_found" && (error.next === "omg jobs" || /^No job\b/i.test(error.message));
}

/** Runs `work` with an `AbortSignal` that aborts when either `parent` aborts or `timeoutMs` elapses. */
async function withDeadline<T>(parent: AbortSignal | undefined, timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener("abort", forward, { once: true });
  const deadline = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(deadline);
    parent?.removeEventListener("abort", forward);
  }
}

export interface ChatItemsStore {
  /** Subscribes to all item updates, including 50ms-throttled streaming text deltas. */
  subscribe(listener: () => void): () => void;
  getSnapshot(): ChatItem[];
  /** Subscribes only to structural updates (load/resync/reset/`chat.item`), ignoring streaming text deltas. */
  subscribeStructure(listener: () => void): () => void;
  getStructureSnapshot(): ChatItem[];
}

export class ChatItemsStoreImpl implements ChatItemsStore {
  #raw: ChatItem[] = [];
  #standIn: ChatItem[] | undefined;
  #snapshot: ChatItem[];
  #structural: ChatItem[];
  #epoch = 0;
  #touched = new Map<string, number>();
  #touchedEvent = new Map<string, EventCursor>();
  #removed = new Map<string, number>();
  #removedEvent = new Map<string, EventCursor>();
  #clearedRetryingEpoch = 0;
  #clearedRetryingEvent: EventCursor | undefined;
  #listeners = new Set<() => void>();
  #structureListeners = new Set<() => void>();

  constructor(standIn?: ChatItem[]) {
    this.#standIn = standIn;
    this.#snapshot = standIn ? [...standIn] : [];
    this.#structural = this.#snapshot;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): ChatItem[] => this.#snapshot;

  subscribeStructure = (listener: () => void): (() => void) => {
    this.#structureListeners.add(listener);
    return () => this.#structureListeners.delete(listener);
  };

  getStructureSnapshot = (): ChatItem[] => this.#structural;

  #commit(structural: boolean): void {
    const next = this.#standIn ? merge(this.#standIn, this.#raw) : this.#raw;
    if (next === this.#snapshot && (!structural || next === this.#structural)) return;
    this.#snapshot = next;
    if (structural) this.#structural = next;
    for (const listener of this.#listeners) listener();
    if (structural) for (const listener of this.#structureListeners) listener();
  }

  reset(standIn?: ChatItem[]): void {
    this.#raw = [];
    this.#standIn = standIn;
    this.#touched.clear();
    this.#touchedEvent.clear();
    this.#removed.clear();
    this.#removedEvent.clear();
    this.#clearedRetryingEpoch = 0;
    this.#clearedRetryingEvent = undefined;
    this.#epoch += 1;
    this.#commit(true);
  }

  /** Marks the start of a `chat_show` fetch so only SSE updates arriving after this boundary layer onto the snapshot. */
  beginSync(): number {
    this.#epoch += 1;
    return this.#epoch;
  }

  #noteCursor(map: Map<string, EventCursor>, id: string, cursor: EventCursor | undefined): void {
    if (!cursor) {
      map.delete(id);
      return;
    }
    map.set(id, maxCursor(map.get(id), cursor));
  }

  #isAfterSnapshot(
    epoch: number | undefined,
    cursor: EventCursor | undefined,
    sinceEpoch: number | undefined,
    snapshotCursor: EventCursor | undefined,
  ): boolean {
    if (snapshotCursor && cursor) return cursor.boot === snapshotCursor.boot && cursor.id > snapshotCursor.id;
    if (sinceEpoch !== undefined) return (epoch ?? 0) >= sinceEpoch;
    return true;
  }

  mergeFromServer(serverItems: ChatItem[], sinceEpoch?: number, snapshotCursor?: EventCursor): void {
    this.#standIn = undefined;
    const filterActive = sinceEpoch !== undefined || snapshotCursor !== undefined;
    const filteredServer = filterActive
      ? serverItems.filter((item) => {
          if (this.#removed.has(item.id) && this.#isAfterSnapshot(this.#removed.get(item.id), this.#removedEvent.get(item.id), sinceEpoch, snapshotCursor)) {
            return false;
          }
          if (
            item.kind === "note" &&
            item.about === "retrying" &&
            this.#clearedRetryingEpoch > 0 &&
            this.#isAfterSnapshot(this.#clearedRetryingEpoch, this.#clearedRetryingEvent, sinceEpoch, snapshotCursor)
          ) {
            return false;
          }
          return true;
        })
      : serverItems;
    this.#raw = merge(
      filteredServer,
      this.#raw,
      filterActive ? (id) => this.#touched.has(id) && this.#isAfterSnapshot(this.#touched.get(id), this.#touchedEvent.get(id), sinceEpoch, snapshotCursor) : undefined,
    );
    this.#commit(true);
  }

  clearStandIn(): void {
    if (!this.#standIn) return;
    this.#standIn = undefined;
    this.#commit(true);
  }

  upsert(item: ChatItem, cursor?: EventCursor): void {
    const isClearRetry = item.kind === "note" && item.about === "retrying" && !item.text;
    if (isClearRetry) {
      this.#removed.set(item.id, this.#epoch);
      this.#noteCursor(this.#removedEvent, item.id, cursor);
      this.#touched.delete(item.id);
      this.#touchedEvent.delete(item.id);
    } else {
      this.#removed.delete(item.id);
      this.#removedEvent.delete(item.id);
      this.#touched.set(item.id, this.#epoch);
      this.#noteCursor(this.#touchedEvent, item.id, cursor);
    }
    const nextRaw = upsert(this.#raw, item);
    const nextStandIn = this.#standIn && isClearRetry ? upsert(this.#standIn, item) : this.#standIn;
    if (nextRaw === this.#raw && nextStandIn === this.#standIn) return;
    this.#raw = nextRaw;
    this.#standIn = nextStandIn;
    this.#commit(true);
  }

  clearRetryingNotes(cursor?: EventCursor): void {
    this.#clearedRetryingEpoch = this.#epoch;
    this.#clearedRetryingEvent = cursor ? maxCursor(this.#clearedRetryingEvent, cursor) : undefined;
    const isRetrying = (item: ChatItem) => item.kind === "note" && item.about === "retrying";
    let changed = false;
    if (this.#raw.some(isRetrying)) {
      this.#raw = this.#raw.filter((item) => !isRetrying(item));
      changed = true;
    }
    if (this.#standIn?.some(isRetrying)) {
      this.#standIn = this.#standIn.filter((item) => !isRetrying(item));
      changed = true;
    }
    if (changed) this.#commit(true);
  }

  clearHelperProgress(): void {
    let changed = false;
    const strip = (list: ChatItem[]) => {
      let next = list;
      for (let i = 0; i < list.length; i++) {
        const item = list[i]!;
        // Delegated worker chats outlive the parent turn; clear only native turn-scoped helper progress here.
        if (item.kind === "tool" && item.helperProgress && !item.step?.helper?.delegate) {
          if (next === list) next = [...list];
          const { helperProgress: _dropped, ...rest } = item;
          next[i] = rest;
          changed = true;
        }
      }
      return next;
    };
    this.#raw = strip(this.#raw);
    if (this.#standIn) this.#standIn = strip(this.#standIn);
    if (changed) this.#commit(false);
  }

  applyHelperProgress(event: ChatHelperEvent, activeChat: string | undefined, cursor?: EventCursor): void {
    if (event.chat !== activeChat) return;
    let index = -1;
    for (let i = this.#raw.length - 1; i >= 0; i--) {
      if (this.#raw[i]!.id === event.item && this.#raw[i]!.kind === "tool") {
        index = i;
        break;
      }
    }
    if (index === -1) return;
    const item = this.#raw[index] as ChatItem & { kind: "tool" };
    if (event.progress === null) {
      if (!item.helperProgress) return;
      this.#touched.set(event.item, this.#epoch);
      this.#noteCursor(this.#touchedEvent, event.item, cursor);
      const next = [...this.#raw];
      const { helperProgress: _dropped, ...rest } = item;
      next[index] = rest;
      this.#raw = next;
      this.#commit(false);
      return;
    }
    if (item.status !== "running") return;
    this.#touched.set(event.item, this.#epoch);
    this.#noteCursor(this.#touchedEvent, event.item, cursor);
    const next = [...this.#raw];
    next[index] = { ...item, helperProgress: event.progress };
    this.#raw = next;
    this.#commit(false);
  }

  applyDeltas(
    batch: ChatDeltaEvent[],
    activeChat: string | undefined,
    onMissing: (chatId: string) => void,
    cursors?: readonly (EventCursor | undefined)[],
  ): void {
    let next = this.#raw;
    for (let idx = 0; idx < batch.length; idx++) {
      const delta = batch[idx]!;
      if (delta.chat !== activeChat) continue;
      let index = -1;
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i]!.id === delta.item && next[i]!.kind === "agent") {
          index = i;
          break;
        }
      }
      if (index === -1) {
        onMissing(delta.chat);
        continue;
      }
      const item = next[index] as ChatItem & { kind: "agent" };
      if (item.text.length < delta.offset) {
        onMissing(delta.chat);
        continue;
      }
      const end = delta.offset + delta.text.length;
      if (end <= item.text.length) continue;
      const append = delta.offset < item.text.length ? delta.text.slice(item.text.length - delta.offset) : delta.text;
      if (next === this.#raw) next = [...this.#raw];
      this.#touched.set(delta.item, this.#epoch);
      this.#noteCursor(this.#touchedEvent, delta.item, cursors?.[idx]);
      next[index] = { ...item, text: item.text + append };
    }
    if (next === this.#raw) return;
    this.#raw = next;
    this.#commit(false);
  }
}

/** Subscribes to live chat items (structural updates + 50ms-throttled streaming deltas) without re-rendering Project. */
export function useChatItems(state: ChatState): ChatItem[] {
  return useSyncExternalStore(state.itemsStore.subscribe, state.itemsStore.getSnapshot);
}

/** Subscribes only to structural chat items (ignores high-frequency streaming deltas). */
export function useChatStructuralItems(state: ChatState): ChatItem[] {
  return useSyncExternalStore(state.itemsStore.subscribeStructure, state.itemsStore.getStructureSnapshot);
}

/** One project's chats: the list, the one shown, what it says, and what can be done with it. */
/** `fresh`: start on a new chat instead of the latest ("Try it" from the plugins page puts its words in its box). */
export function useChat(client: EngineClient, root: string, { fresh = false, initialChat, panel }: { fresh?: boolean; initialChat?: string; panel?: string } = {}) {
  const [initialState] = useState(() => {
    const listEntry = cachedChatList(root, panel);
    const sharedAgents = listEntry?.agents ? { agents: listEntry.agents, defaultPermission: listEntry.defaultPermission } : cachedLastAgents();
    const requested = !fresh && initialChat ? initialChat : undefined;
    const restoredId = !fresh && !requested ? lastChatId(root, panel) : undefined;
    const startId = requested ?? restoredId;
    const snapshot = startId ? cachedChatSnapshot(root, startId, panel) : undefined;
    return {
      chats: listEntry?.chats,
      agents: sharedAgents?.agents ?? [],
      agentsLoaded: Boolean(sharedAgents),
      defaultPermission: sharedAgents?.defaultPermission ?? DEFAULT_CHAT_PERMISSION,
      restoredId,
      startId,
      snapshot,
    };
  });
  const [agents, setAgents] = useState<Agent[]>(initialState.agents);
  const [agentsLoaded, setAgentsLoaded] = useState(initialState.agentsLoaded);
  const [chats, setChats] = useState<ChatSummary[] | undefined>(initialState.chats);
  /** The chat shown; undefined while writing the first message of a new one. */
  const [current, setCurrent] = useState<string | undefined>(initialState.startId);
  /** Summary from the most recent `chat_show` (or cached snapshot) so headers and controls work before `chats` resolves. */
  const [loadedChat, setLoadedChat] = useState<ChatSummary | undefined>(initialState.snapshot?.chat);
  const [newAgent, setNewAgent] = useState<string>();
  /**
   * The model and effort picked for the next message: a new chat's, or a change to the shown chat's. Undefined: as
   * it is; effort "default": the agent's own.
   */
  /** A model chosen in the menu for the next message; `agent`: another agent's, which the chat moves to with it. */
  const [picked, setPicked] = useState<PickedSelection>();
  /** Exact `picked` selections belonging to in-flight jobs that outlived the initial admission wait (`jobId -> picked`). */
  const pendingJobPicks = useRef(new Map<string, PickedSelection>());
  const visibleAgentNames = useMemo(
    () => (agents.length ? visiblePickerAgents(agents).map((candidate) => candidate.name) : undefined),
    [agents],
  );
  const visibleAgentSet = useMemo(() => (visibleAgentNames ? new Set(visibleAgentNames) : undefined), [visibleAgentNames]);
  const { models, load: loadLists } = useAgentModels(client, visibleAgentNames);
  const [commands, setCommands] = useState<Record<string, ChatCommand[] | "loading" | "failed">>({});
  /** Each agent's subscription windows, asked when the model menu opens (the engine asks its program once a minute). */
  const [limits, setLimits] = useState<Record<string, AgentLimit[]>>({});
  const [itemsStore] = useState(() => new ChatItemsStoreImpl(initialState.snapshot?.items));
  const [attention, setAttention] = useState(() => itemsStore.getStructureSnapshot().some(waitsForAnswer));
  /** Text picked in the chat, quoted into the box; a new `at` quotes again. */
  const [quote, setQuote] = useState<{ text: string; at: number }>();
  const [loadingChat, setLoadingChat] = useState(Boolean(initialState.startId));
  /** The chat currently displaying a cached SWR snapshot while `chat_show` revalidates in the background. */
  const [prefilledChat, setPrefilledChat] = useState<string | undefined>(initialState.snapshot ? initialState.startId : undefined);
  /** The chat read through; only a read one is kept in the snapshot cache. */
  const read = useRef<string>(undefined);
  const [status, setStatus] = useState<ChatStatus>(initialState.snapshot?.status ?? "off");
  /** Messages waiting for the agent's turn to end. */
  const [queued, setQueued] = useState<ChatQueued[]>(initialState.snapshot?.queued ?? []);
  /** Messages set to go later (`/later`). */
  const [later, setLater] = useState<ChatLater[]>(initialState.snapshot?.later ?? []);
  const [failed, setFailed] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const pendingStart = useRef<{ chat?: string; stop?: boolean; timer?: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const clearStarting = useCallback(() => {
    if (pendingStart.current?.timer !== undefined) clearTimeout(pendingStart.current.timer);
    pendingStart.current = undefined;
    setStarting(false);
  }, []);
  const markStarting = useCallback(
    (chat?: string) => {
      if (pendingStart.current?.timer !== undefined) clearTimeout(pendingStart.current.timer);
      pendingStart.current = { ...(chat ? { chat } : {}), timer: setTimeout(clearStarting, 5_000) };
      setStarting(true);
    },
    [clearStarting],
  );
  useEffect(() => () => {
    if (pendingStart.current?.timer !== undefined) clearTimeout(pendingStart.current.timer);
  }, []);
  /** Plan mode, as OhMyGame's composer: on until turned off, persisted per chat (#119). */
  const [planning, setPlanningState] = useState(() => readChatDraft(chatDraftKey(root, initialState.startId, panel)).planning);
  const [defaultPermission, setDefaultPermission] = useState<ChatPermissionMode>(initialState.defaultPermission);
  const rememberedPermission = useChoiceValue(readPermissionChoice);
  const fail = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);
  const currentRef = useRef(current);
  currentRef.current = current;
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const planningRef = useRef(planning);
  planningRef.current = planning;
  const setPlanning = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const value = typeof next === "function" ? next(planningRef.current) : next;
      planningRef.current = value;
      writeChatDraft(chatDraftKey(root, currentRef.current, panel), { planning: value });
      setPlanningState(value);
    },
    [root, panel],
  );
  useEffect(() => {
    const next = readChatDraft(chatDraftKey(root, current, panel)).planning;
    planningRef.current = next;
    setPlanningState(next);
  }, [root, current, panel]);

  const mountedRef = useRef(true);
  const unmountAbortRef = useRef(new AbortController());
  const listSeq = useRef(0);
  const startFresh = useRef(fresh);
  const startChat = useRef(initialChat);
  const userChose = useRef(false);
  const initialSelectionApplied = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    unmountAbortRef.current = new AbortController();
    return () => {
      mountedRef.current = false;
      unmountAbortRef.current.abort();
      listSeq.current += 1;
    };
  }, []);
  const loadList = useCallback(() => {
    const seq = ++listSeq.current;
    return loadProjectChatList(root, panel, { client, force: true }).then((entry) => {
      if (!mountedRef.current || seq !== listSeq.current) return undefined;
      if (entry.agents) {
        setAgents(entry.agents);
        setAgentsLoaded(true);
      }
      const merged = entry.chats;
      setChats(merged);
      if (entry.defaultPermission) setDefaultPermission(entry.defaultPermission);
      if (!initialSelectionApplied.current) {
        initialSelectionApplied.current = true;
        if (!userChose.current) {
          const requested = !startFresh.current ? startChat.current : undefined;
          const requestedFound = requested ? merged.some((each) => each.id === requested) : false;
          if (requested && !requestedFound) {
            evictChatSnapshot(root, requested, panel);
            setCurrent(undefined);
            setFailed(t("chat.linkedChatMissing"));
          } else {
            setCurrent(
              (chosen) =>
                // The one shown last, unless it has gone since (deleted, archived, or from another page).
                (chosen && (chosen !== initialState.restoredId || merged.some((each) => each.id === chosen)) ? chosen : undefined) ??
                (startFresh.current ? undefined : requestedFound ? requested : merged[0]?.id),
            );
          }
        }
      }
      return entry;
    });
  }, [client, root, panel, initialState.restoredId]);

  useEffect(() => {
    loadList().catch(fail);
  }, [loadList, fail]);

  // Without an agent, the person is likely installing one in a terminal: look again when they come back.
  const ready = useMemo(() => agents.filter((candidate) => candidate.installed), [agents]);
  const checkAgain = useCallback(() => void loadList().catch(fail), [loadList, fail]);
  // Coming back from installing one, signing in in a terminal or adding a key: asked again.
  const needed = !ready.length || agents.some((candidate) => candidate.needs);
  useEffect(() => {
    if (!agents.length || !needed) return;
    addEventListener("focus", checkAgain);
    return () => removeEventListener("focus", checkAgain);
  }, [agents.length, needed, checkAgain]);

  // The chosen chat: what it holds now, then what changes.
  /** Running `chat_send`/`chat_edit` jobs started by this hook (`jobId -> chatId`) so late failures stay scoped to their owning chat. */
  const pendingJobs = useRef(new Map<string, string>());
  /** Bounded SSE job outcomes that arrived before their HTTP 202 response (`terminal` always supersedes `"admitted"`). */
  const preAckJobs = useRef(new Map<string, PreAckJobState>());
  /** Tracks `chat_send` jobs still awaiting initial admission (`job.progress`/`job.finished`) so rejected sends keep composer drafts. */
  type AdmissionOutcome = "admitted" | "timeout" | "cancelled";
  const pendingAdmission = useRef(
    new Map<string, { chat: string; accept: (outcome: AdmissionOutcome) => void; reject: (error: EngineCallError) => void; timer: ReturnType<typeof setTimeout> }>(),
  );
  /** Active job-scoped visibility recovery watchers (`jobId -> { chat, cancel }`), cancelled on SSE progress/finish, chat switch, or unmount. */
  const pendingRecovery = useRef(new Map<string, { chat: string; cancel: () => void }>());
  /** Highest `(boot, event)` cursor confirmed by `chat_show` for the active chat so delayed SSE replay never rolls state backward. */
  const snapshotEventRef = useRef<{ chat: string; boot: string; id: number } | null>(null);
  /** Highest SSE `(boot, event)` cursors applied to the active chat per domain, reconciled against `chat_show`'s cursor. */
  const metaEventRef = useRef<EventCursor | null>(null);
  const statusEventRef = useRef<EventCursor | null>(null);
  const queuedEventRef = useRef<EventCursor | null>(null);
  const laterEventRef = useRef<EventCursor | null>(null);
  /** Synchronous per-chat status tracker shared between `fetchChat` and SSE bursts so turn completions never miss `loadList`. */
  const liveStatusRef = useRef(new Map<string, ChatStatus>());
  const releaseJobPick = useCallback((jobId: string, clear: boolean) => {
    const staged = pendingJobPicks.current.get(jobId);
    if (!staged) return;
    pendingJobPicks.current.delete(jobId);
    if (clear) setPicked((prev) => (prev === staged ? undefined : prev));
  }, []);
  const clearStartingIfIdle = useCallback(
    (chatId: string) => {
      if (currentRef.current !== chatId) return;
      for (const owner of pendingJobs.current.values()) {
        if (owner === chatId) return;
      }
      clearStarting();
    },
    [clearStarting],
  );
  const cancelRecovery = useCallback((jobId: string) => {
    const watcher = pendingRecovery.current.get(jobId);
    if (!watcher) return;
    pendingRecovery.current.delete(jobId);
    watcher.cancel();
  }, []);
  const cancelAllRecovery = useCallback((exceptChat?: string) => {
    for (const [jobId, watcher] of pendingRecovery.current) {
      if (exceptChat !== undefined && watcher.chat === exceptChat) continue;
      pendingRecovery.current.delete(jobId);
      watcher.cancel();
    }
  }, []);
  useEffect(
    () => () => {
      for (const entry of pendingAdmission.current.values()) {
        clearTimeout(entry.timer);
        entry.accept("cancelled");
      }
      pendingAdmission.current.clear();
      cancelAllRecovery();
      pendingJobPicks.current.clear();
      pendingJobs.current.clear();
      preAckJobs.current.clear();
    },
    [cancelAllRecovery],
  );
  const fetchJobWithDeadline = useCallback(
    (jobId: string, signal?: AbortSignal) => withDeadline(signal, RECOVERY_PROBE_TIMEOUT_MS, (s) => client.job(jobId, 0, s)),
    [client],
  );
  const readJobError = useCallback(
    async (jobId: string, signal?: AbortSignal): Promise<{ error?: EngineCallError; ignored?: boolean }> => {
      const result = await fetchJobWithDeadline(jobId, signal).catch(() => undefined);
      if (!result || result.ok || !("error" in result)) return {};
      // Removing a message from the queue or cancelling a job is user-initiated, not an error.
      if (result.error.code === "cancelled" || result.error.reason === "unqueued") return { ignored: true };
      return { error: new EngineCallError(result.error) };
    },
    [fetchJobWithDeadline],
  );
  const reportJobFailure = useCallback(
    (jobId: string, chatId: string, entry?: string) => {
      void readJobError(jobId, unmountAbortRef.current.signal).then(({ error, ignored }) => {
        if (!mountedRef.current || currentRef.current !== chatId || ignored) return;
        // Turn errors are already persisted as a terminal `note` item and rendered by `<TurnError>`.
        if (hasTurnErrorNote(itemsStore.getSnapshot(), error?.message)) return;
        fail(
          error ??
            new EngineCallError({
              code: "failed",
              message: entry === "chat_edit" ? "Could not edit the message." : "Could not send the message.",
              retryable: false,
            }),
        );
      });
    },
    [readJobError, fail, itemsStore],
  );
  const syncSeq = useRef(0);
  const chatGen = useRef(0);
  const appliedSyncSeq = useRef(0);
  const metaEpoch = useRef(0);
  const statusEpoch = useRef(0);
  const queuedEpoch = useRef(0);
  const laterEpoch = useRef(0);
  type FetchOutcome = "ok" | "stale" | "failed";
  const fetchChat = useCallback(
    (chatId: string, { silent = false, signal }: { silent?: boolean; signal?: AbortSignal } = {}): Promise<FetchOutcome> => {
      const gen = chatGen.current;
      const seq = ++syncSeq.current;
      const since = itemsStore.beginSync();
      const m0 = metaEpoch.current;
      const ls0 = listSeq.current;
      const s0 = statusEpoch.current;
      const q0 = queuedEpoch.current;
      const l0 = laterEpoch.current;
      return client
        .run("chat_show", { chat: chatId }, signal ? { signal } : {})
        .then((result): FetchOutcome => {
          if (!mountedRef.current || currentRef.current !== chatId || gen !== chatGen.current || seq < appliedSyncSeq.current) {
            return "stale";
          }
          const data = result.data as { chat: ChatSummary; items: ChatItem[]; later?: ChatLater[]; boot?: string; event?: number };
          const snapshotCursor: EventCursor | undefined =
            typeof data.boot === "string" && data.boot && typeof data.event === "number" && Number.isFinite(data.event)
              ? { boot: data.boot, id: data.event }
              : undefined;
          const prevSnap = snapshotEventRef.current;
          if (snapshotCursor && prevSnap && prevSnap.chat === chatId && prevSnap.boot === snapshotCursor.boot && snapshotCursor.id < prevSnap.id) {
            return "stale";
          }
          appliedSyncSeq.current = seq;
          const outOfScope = Boolean(data.chat.archivedAt) || (data.chat.panel ?? undefined) !== panel;
          if (outOfScope) {
            snapshotEventRef.current = null;
            evictChatSnapshot(root, chatId, panel);
            itemsStore.reset(undefined);
            setLoadedChat(undefined);
            setPrefilledChat(undefined);
            setLoadingChat(false);
            setCurrent(undefined);
            if (!startFresh.current && startChat.current === chatId && !userChose.current) {
              setFailed(t("chat.linkedChatMissing"));
            }
            return "ok";
          }
          if (snapshotCursor) {
            snapshotEventRef.current =
              prevSnap && prevSnap.chat === chatId && prevSnap.boot === snapshotCursor.boot
                ? { chat: chatId, boot: snapshotCursor.boot, id: Math.max(prevSnap.id, snapshotCursor.id) }
                : { chat: chatId, boot: snapshotCursor.boot, id: snapshotCursor.id };
          }
          // Reconcile against each update's event cursor when present so delayed SSE arriving mid-fetch never beats a newer snapshot.
          itemsStore.mergeFromServer(data.items, since, snapshotCursor);
          const syncMeta = !sseNewerThanSnapshot(metaEventRef.current, snapshotCursor, metaEpoch.current !== m0);
          const syncStatus = !sseNewerThanSnapshot(statusEventRef.current, snapshotCursor, statusEpoch.current !== s0);
          const syncQueued = !sseNewerThanSnapshot(queuedEventRef.current, snapshotCursor, queuedEpoch.current !== q0);
          const syncLater = !sseNewerThanSnapshot(laterEventRef.current, snapshotCursor, laterEpoch.current !== l0);
          const nextQueued = data.chat.queued ?? [];
          if (syncMeta || syncStatus || syncQueued) {
            const patchSummary = (candidate: ChatSummary): ChatSummary => {
              let next = syncMeta ? mergeChatSummary(candidate, data.chat) : candidate;
              if (syncStatus && next.status !== data.chat.status) next = { ...next, status: data.chat.status };
              if (syncQueued) next = withChatQueue(next, nextQueued);
              return next;
            };
            setLoadedChat((prev) => {
              if (prev?.id === chatId) return patchSummary(prev);
              if (!syncMeta) return prev;
              let next = data.chat;
              if (!syncStatus) next = { ...next, status: statusRef.current };
              if (!syncQueued) next = withChatQueue(next, queuedRef.current);
              return next;
            });
            if (listSeq.current === ls0) {
              setChats((list) => list?.map((candidate) => (candidate.id === chatId ? patchSummary(candidate) : candidate)));
            }
          }
          if (syncStatus) {
            liveStatusRef.current.set(chatId, data.chat.status);
            if (data.chat.status === "idle" || data.chat.status === "off") {
              itemsStore.clearRetryingNotes(snapshotCursor);
              itemsStore.clearHelperProgress();
            }
            setStatus(data.chat.status);
            if (data.chat.status === "working" || data.chat.status === "waiting") clearStarting();
          }
          if (syncQueued) setQueued(nextQueued);
          if (syncLater) setLater(data.later ?? []);
          read.current = chatId;
          rememberLastChatId(root, chatId, panel);
          setPrefilledChat(undefined);
          setLoadingChat(false);
          return "ok";
        })
        .catch((cause: unknown): FetchOutcome => {
          if (!mountedRef.current || currentRef.current !== chatId || gen !== chatGen.current || seq < appliedSyncSeq.current) {
            return "stale";
          }
          if (silent) return "failed";
          itemsStore.clearStandIn();
          setPrefilledChat(undefined);
          setLoadingChat(false);
          const notFound = cause instanceof EngineCallError && cause.body.code === "not_found";
          if (notFound) evictChatSnapshot(root, chatId, panel);
          // The explicitly linked `?chat=<id>` is gone or out of scope.
          if (notFound && !startFresh.current && startChat.current === chatId && !userChose.current) {
            setCurrent(undefined);
            setFailed(t("chat.linkedChatMissing"));
            return "failed";
          }
          // The one shown last went while away: the list picks another.
          if (notFound && initialState.restoredId === chatId && !userChose.current) return "failed";
          fail(cause);
          return "failed";
        });
    },
    [client, root, panel, fail, initialState.restoredId, itemsStore, clearStarting],
  );
  const resyncChat = useCallback(
    (chatId: string, signal?: AbortSignal) => fetchChat(chatId, { silent: true, ...(signal ? { signal } : {}) }),
    [fetchChat],
  );
  /**
   * Bounded job-scoped visibility recovery when SSE has not delivered `job.progress`/`job.finished`:
   * waits briefly for in-flight SSE when admission is already known, otherwise probes `GET /v1/jobs/<id>` with a
   * per-probe timeout until `progress` or terminal status proves visibility before reconciling via `chat_show`.
   */
  const watchJobVisibility = useCallback(
    (jobId: string, chatId: string, options: { persisted?: boolean } = {}) => {
      if (!mountedRef.current || currentRef.current !== chatId) return;
      cancelRecovery(jobId);
      const controller = new AbortController();
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (cancelled) return;
        cancelled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        controller.abort();
        if (pendingRecovery.current.get(jobId)?.cancel === stop) pendingRecovery.current.delete(jobId);
      };
      pendingRecovery.current.set(jobId, { chat: chatId, cancel: stop });

      const active = () => !cancelled && mountedRef.current && currentRef.current === chatId;
      const sleep = (ms: number): Promise<boolean> =>
        ms <= 0
          ? Promise.resolve(active())
          : new Promise<boolean>((resolve) => {
              if (controller.signal.aborted) {
                resolve(false);
                return;
              }
              const onAbort = () => {
                if (timer !== undefined) {
                  clearTimeout(timer);
                  timer = undefined;
                }
                resolve(false);
              };
              controller.signal.addEventListener("abort", onAbort, { once: true });
              timer = setTimeout(() => {
                timer = undefined;
                controller.signal.removeEventListener("abort", onAbort);
                resolve(active());
              }, ms);
            });
      let persisted = Boolean(options.persisted);
      const tryResync = async (): Promise<boolean> => {
        const outcome = await withDeadline(controller.signal, RECOVERY_PROBE_TIMEOUT_MS, (s) => resyncChat(chatId, s));
        if (outcome === "failed") return false;
        if (persisted && active()) releaseJobPick(jobId, true);
        return true;
      };
      const settleFailed = async (err?: EngineCallError["body"]): Promise<boolean> => {
        if (!pendingJobs.current.delete(jobId)) return false;
        releaseJobPick(jobId, false);
        clearStartingIfIdle(chatId);
        // Reconcile the transcript when the turn may have persisted a user message or error note before failing/cancelling.
        const mayHavePersisted =
          !err || err.code === "failed" || err.code === "cancelled" || Boolean(err.next?.startsWith("omg chat show"));
        const synced = mayHavePersisted ? await tryResync() : true;
        if (
          mountedRef.current &&
          currentRef.current === chatId &&
          err &&
          err.code !== "cancelled" &&
          err.reason !== "unqueued" &&
          !hasTurnErrorNote(itemsStore.getSnapshot(), err.message)
        ) {
          fail(new EngineCallError(err));
        }
        if (mayHavePersisted && !synced) {
          persisted = true;
          return true;
        }
        return false;
      };

      void (async () => {
        try {
          if (persisted) {
            if (!(await sleep(PERSISTED_RESYNC_DELAY_MS))) return;
            if (await tryResync()) return;
            if (!active()) return;
          }
          for (let attempt = 0; attempt < RECOVERY_PROBE_DELAYS_MS.length; attempt++) {
            const waitMs = persisted && attempt === 0 ? RECOVERY_PROBE_DELAYS_MS[1]! : RECOVERY_PROBE_DELAYS_MS[attempt]!;
            if (!(await sleep(waitMs))) return;
            if (persisted) {
              if (await tryResync()) return;
              continue;
            }
            let state: Awaited<ReturnType<EngineClient["job"]>>;
            try {
              state = await fetchJobWithDeadline(jobId, controller.signal);
            } catch {
              if (!active()) return;
              // Retry transient probe timeouts/errors within the bounded schedule; on final attempt do one best-effort resync.
              if (attempt === RECOVERY_PROBE_DELAYS_MS.length - 1) await tryResync();
              continue;
            }
            if (!active()) return;
            if ("result" in state || ("job" in state && state.job?.status === "succeeded")) {
              pendingJobs.current.delete(jobId);
              releaseJobPick(jobId, true);
              clearStartingIfIdle(chatId);
              persisted = true;
              if (await tryResync()) return;
              continue;
            }
            if ("job" in state && state.job) {
              if (state.job.status === "running") {
                if (state.job.progress) {
                  releaseJobPick(jobId, true);
                  persisted = true;
                  if (await tryResync()) return;
                }
                // Still preparing (`prepare()` / arrival queue): do not call `chat_show` yet.
                continue;
              }
              if (state.job.status === "failed" || state.job.status === "cancelled") {
                if (await settleFailed(state.job.status === "failed" ? state.job.error : undefined)) continue;
                return;
              }
            }
            if ("error" in state) {
              if (isMissingJobError(state.error)) {
                pendingJobs.current.delete(jobId);
                releaseJobPick(jobId, false);
                clearStartingIfIdle(chatId);
                persisted = true;
                if (await tryResync()) return;
                continue;
              }
              if (await settleFailed(state.error)) continue;
              return;
            }
            await tryResync();
            return;
          }
        } finally {
          stop();
        }
      })();
    },
    [cancelRecovery, clearStartingIfIdle, fail, fetchJobWithDeadline, itemsStore, releaseJobPick, resyncChat],
  );
  useEffect(() => {
    const createdBySend = Boolean(current && pendingStart.current?.chat === current);
    const cached = current ? cachedChatSnapshot(root, current, panel) : undefined;
    const fallbackQueued = current ? (chatsRef.current?.find((candidate) => candidate.id === current)?.queued ?? []) : [];
    snapshotEventRef.current = null;
    metaEventRef.current = null;
    statusEventRef.current = null;
    queuedEventRef.current = null;
    laterEventRef.current = null;
    cancelAllRecovery(current);
    itemsStore.reset(cached?.items);
    setLoadedChat(cached?.chat ?? (current && loadedChatRef.current?.id === current ? loadedChatRef.current : undefined));
    setStatus(cached?.status ?? "off");
    setQueued(cached?.queued ?? fallbackQueued);
    setLater(cached?.later ?? []);
    if (!createdBySend) {
      clearStarting();
      setStopping(false);
    }
    if (!current) {
      chatGen.current += 1;
      appliedSyncSeq.current = 0;
      read.current = undefined;
      setPrefilledChat(undefined);
      setLoadingChat(false);
      return;
    }
    chatGen.current += 1;
    appliedSyncSeq.current = 0;
    read.current = undefined;
    setPrefilledChat(cached ? current : undefined);
    setLoadingChat(true);
    void fetchChat(current);
    return () => {
      chatGen.current += 1;
    };
  }, [root, panel, current, itemsStore, clearStarting, fetchChat, cancelAllRecovery]);

  // Keep Workspace's header pill boolean in sync without subscribing Workspace to streaming deltas.
  useEffect(() => {
    const syncAttention = () => setAttention(itemsStore.getStructureSnapshot().some(waitsForAnswer));
    syncAttention();
    return itemsStore.subscribeStructure(syncAttention);
  }, [itemsStore]);

  // Kept for coming back and rapid A ↔ B switching: only a fully read chat, never a half-read stand-in.
  const statusRef = useRef(status);
  statusRef.current = status;
  const queuedRef = useRef(queued);
  queuedRef.current = queued;
  const laterRef = useRef(later);
  laterRef.current = later;
  const loadingRef = useRef(loadingChat);
  loadingRef.current = loadingChat;
  const loadedChatRef = useRef(loadedChat);
  loadedChatRef.current = loadedChat;
  const persistSnapshot = useCallback(() => {
    const id = currentRef.current;
    if (!id || loadingRef.current || read.current !== id) return;
    rememberLastChatId(root, id, panel);
    const summary = chatsRef.current?.find((candidate) => candidate.id === id) ?? (loadedChatRef.current?.id === id ? loadedChatRef.current : undefined);
    rememberChatSnapshot(
      root,
      id,
      {
        ...(summary ? { chat: summary } : {}),
        items: itemsStore.getSnapshot(),
        status: statusRef.current,
        queued: queuedRef.current,
        later: laterRef.current,
      },
      panel,
    );
  }, [root, panel, itemsStore]);
  useEffect(() => {
    persistSnapshot();
    return itemsStore.subscribe(persistSnapshot);
  }, [persistSnapshot, itemsStore, current, status, queued, later, loadingChat, loadedChat]);
  // Until it is read again, the cached snapshot stands in cleanly while SSE updates layer on top.
  const prefilled = loadingChat && current !== undefined && prefilledChat === current;

  useEffect(() => {
    if (!starting && status !== "working" && status !== "waiting") setStopping(false);
  }, [status, starting]);

  useEffect(() => {
    let deltaQueue: { delta: ChatDeltaEvent; cursor?: EventCursor }[] = [];
    let deltaTimer: number | null = null;
    let lastDeltaFlushAt = 0;
    let resyncTimer: number | null = null;
    const liveStatus = liveStatusRef.current;
    const scheduleResync = (chatId: string) => {
      if (resyncTimer !== null) return;
      resyncTimer = window.setTimeout(() => {
        resyncTimer = null;
        if (currentRef.current === chatId) void resyncChat(chatId);
      }, 150);
    };
    const flushDeltas = () => {
      if (deltaTimer !== null) {
        clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (!deltaQueue.length) return;
      const queued = deltaQueue;
      deltaQueue = [];
      lastDeltaFlushAt = performance.now();
      const snap = snapshotEventRef.current;
      const batch: ChatDeltaEvent[] = [];
      const cursors: (EventCursor | undefined)[] = [];
      for (const entry of queued) {
        if (snap && snap.chat === entry.delta.chat && entry.cursor && snap.boot === entry.cursor.boot && entry.cursor.id <= snap.id) {
          continue;
        }
        batch.push(entry.delta);
        cursors.push(entry.cursor);
      }
      if (batch.length) itemsStore.applyDeltas(batch, currentRef.current, scheduleResync, cursors);
    };
    const isChatTurnEntry = (entry?: string) => !entry || entry === "chat_send" || entry === "chat_edit";
    const stop = onNewEvents((event) => {
      if (event.type === "job.progress") {
        const job = event.data as { id?: string; entry?: string };
        if (job.id) {
          releaseJobPick(job.id, true);
          cancelRecovery(job.id);
          const admitting = pendingAdmission.current.get(job.id);
          if (admitting) {
            clearTimeout(admitting.timer);
            pendingAdmission.current.delete(job.id);
            admitting.accept("admitted");
          } else if (!pendingJobs.current.has(job.id) && isChatTurnEntry(job.entry)) {
            rememberJobOutcome(preAckJobs.current, job.id, "admitted");
          }
        }
        return;
      }
      if (event.type === "job.finished") {
        const job = event.data as JobState;
        releaseJobPick(job.id, job.status === "succeeded");
        cancelRecovery(job.id);
        const admitting = pendingAdmission.current.get(job.id);
        if (admitting) {
          clearTimeout(admitting.timer);
          pendingAdmission.current.delete(job.id);
          pendingJobs.current.delete(job.id);
          if (job.status === "failed") {
            void readJobError(job.id, unmountAbortRef.current.signal).then(({ error, ignored }) => {
              if (ignored) admitting.accept("cancelled");
              else admitting.reject(error ?? new EngineCallError({ code: "failed", message: "Could not send the message.", retryable: false }));
            });
          } else if (job.status === "cancelled") {
            if (mountedRef.current && admitting.chat === currentRef.current) clearStarting();
            admitting.accept("cancelled");
          } else {
            admitting.accept("admitted");
          }
          return;
        }
        const ownedChat = pendingJobs.current.get(job.id);
        if (ownedChat !== undefined) pendingJobs.current.delete(job.id);
        if (job.status === "failed") {
          if (ownedChat !== undefined) {
            clearStartingIfIdle(ownedChat);
            reportJobFailure(job.id, ownedChat, job.entry);
          } else if (isChatTurnEntry(job.entry)) {
            rememberJobOutcome(preAckJobs.current, job.id, "failed");
          }
        } else if (job.status === "cancelled") {
          if (ownedChat !== undefined) {
            clearStartingIfIdle(ownedChat);
          } else if (isChatTurnEntry(job.entry)) {
            rememberJobOutcome(preAckJobs.current, job.id, "cancelled");
          }
        } else if (job.status === "succeeded") {
          if (ownedChat !== undefined) clearStartingIfIdle(ownedChat);
          else if (isChatTurnEntry(job.entry)) {
            rememberJobOutcome(preAckJobs.current, job.id, "succeeded");
          }
        }
        return;
      }
      if (event.type === "config.changed") {
        if ((event.data as { key?: string } | undefined)?.key === "chat.hidden") void loadList().catch(() => {});
        return;
      }
      if (!event.type.startsWith("chat.")) return;
      const data = event.data as ChatStatusEvent | ChatItemEvent | ChatDeltaEvent | ChatHelperEvent | ChatQueueEvent | ChatLaterEvent;
      if (data.project !== root) return;
      const boot = engineBoot();
      const eventCursor: EventCursor | undefined = boot ? { boot, id: event.id } : undefined;
      const snap = snapshotEventRef.current;
      if (snap && snap.chat === data.chat && boot && snap.boot === boot && event.id <= snap.id) return;
      if (event.type === "chat.changed") {
        const { summary } = data as ChatChangedEvent;
        // Renamed or brought back: in the list as it is now; archived or deleted: out of it, and no longer shown.
        // Scope strictly to this panel (or non-panel project chats when `panel` is undefined).
        if (summary && (summary.panel ?? undefined) !== panel) return;
        if (summary && !summary.archivedAt) {
          flushDeltas();
          if (summary.id === currentRef.current) {
            metaEpoch.current += 1;
            if (eventCursor) metaEventRef.current = maxCursor(metaEventRef.current, eventCursor);
          }
          const applyUpsert = (list: ChatSummary[]) =>
            list.some((chat) => chat.id === summary.id)
              ? list.map((chat) => (chat.id === summary.id ? mergeChatSummary(chat, summary) : chat))
              : [summary, ...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          setChats((list) => (list ? applyUpsert(list) : list));
          setLoadedChat((prev) => (prev?.id === summary.id ? mergeChatSummary(prev, summary) : prev));
        } else {
          // Drop queued streaming deltas for a deleted/archived chat before clearing `currentRef` so `persistSnapshot`
          // cannot resurrect it in `snapshotCache` or `lastChatByScope` right after `applyChatCacheEvent` evicted it.
          if (deltaQueue.length) {
            deltaQueue = deltaQueue.filter((entry) => entry.delta.chat !== data.chat);
            if (!deltaQueue.length && deltaTimer !== null) {
              clearTimeout(deltaTimer);
              deltaTimer = null;
            }
          }
          const applyRemove = (list: ChatSummary[]) => list.filter((chat) => chat.id !== data.chat);
          deleteChatDraft(chatDraftKey(root, data.chat, panel));
          liveStatus.delete(data.chat);
          setChats((list) => (list ? applyRemove(list) : list));
          setLoadedChat((prev) => (prev?.id === data.chat ? undefined : prev));
          if (data.chat === currentRef.current) {
            snapshotEventRef.current = null;
            metaEventRef.current = null;
            statusEventRef.current = null;
            queuedEventRef.current = null;
            laterEventRef.current = null;
            metaEpoch.current += 1;
            currentRef.current = undefined;
            read.current = undefined;
            setNewAgent(undefined);
            setPicked((prev) => (prev?.chat === data.chat ? undefined : prev));
            setCurrent(undefined);
          }
        }
        return;
      }
      if (event.type === "chat.later") {
        flushDeltas();
        if (data.chat === currentRef.current) {
          laterEpoch.current += 1;
          if (eventCursor) laterEventRef.current = maxCursor(laterEventRef.current, eventCursor);
          setLater((data as ChatLaterEvent).later);
        }
        return;
      }
      if (event.type === "chat.queue") {
        flushDeltas();
        const nextQueued = (data as ChatQueueEvent).queued;
        setChats((list) => list?.map((chat) => (chat.id === data.chat ? withChatQueue(chat, nextQueued) : chat)));
        if (data.chat === currentRef.current) {
          queuedEpoch.current += 1;
          if (eventCursor) queuedEventRef.current = maxCursor(queuedEventRef.current, eventCursor);
          setQueued(nextQueued);
        }
        return;
      }
      if (event.type === "chat.status") {
        flushDeltas();
        const { status: next } = data as ChatStatusEvent;
        const prevStatus =
          liveStatus.get(data.chat) ??
          chatsRef.current?.find((chat) => chat.id === data.chat)?.status ??
          (data.chat === currentRef.current ? statusRef.current : undefined);
        liveStatus.set(data.chat, next);
        if (next !== "working") lastDeltaFlushAt = 0;
        const applyStatus = (list: ChatSummary[]) => {
          let changed = false;
          const updated = list.map((chat) => {
            if (chat.id !== data.chat || chat.status === next) return chat;
            changed = true;
            return { ...chat, status: next };
          });
          return changed ? updated : list;
        };
        setChats((list) => (list ? applyStatus(list) : list));
        setLoadedChat((prev) => (prev?.id === data.chat && prev.status !== next ? { ...prev, status: next } : prev));
        if (data.chat === currentRef.current) {
          statusEpoch.current += 1;
          if (eventCursor) statusEventRef.current = maxCursor(statusEventRef.current, eventCursor);
          clearStarting();
          setStatus(next);
          if (next === "idle" || next === "off") {
            itemsStore.clearRetryingNotes(eventCursor);
            itemsStore.clearHelperProgress();
          }
        }
        // Only re-probe agent readiness when an active turn ends (not on cold agent boot `off -> idle` from `chat_start`).
        if ((prevStatus === "working" || prevStatus === "waiting") && (next === "idle" || next === "off")) {
          void loadList().catch(() => {});
        }
        return;
      }
      if (event.type === "chat.item") {
        flushDeltas();
        const { item } = data as ChatItemEvent;
        // A chat started elsewhere (the CLI, another device) joins the list.
        if (chatsRef.current && !chatsRef.current.some((chat) => chat.id === data.chat)) void loadList().catch(() => {});
        setChats((list) => {
          if (!list) return list;
          let changed = false;
          const updated = list.map((chat) => {
            if (chat.id !== data.chat) return chat;
            const nextTitle = chat.title || (item.kind === "user" ? item.text : "");
            // Skip workspace-wide re-renders when title is unchanged and `updatedAt` stays in the same minute.
            if (chat.title === nextTitle && (chat.updatedAt === item.at || chat.updatedAt.slice(0, 16) === item.at.slice(0, 16))) return chat;
            changed = true;
            return { ...chat, updatedAt: item.at, title: nextTitle };
          });
          return changed ? updated : list;
        });
        if (data.chat === currentRef.current) {
          itemsStore.upsert(item, eventCursor);
          if (item.kind === "note" && (item.about === "error" || item.about === "limit" || item.about === "signedOut")) {
            setFailed(undefined);
          }
        }
        return;
      }
      if (event.type === "chat.helper") {
        itemsStore.applyHelperProgress(data as ChatHelperEvent, currentRef.current, eventCursor);
        return;
      }
      if (event.type !== "chat.delta" || data.chat !== currentRef.current) return;
      deltaQueue.push({ delta: data as ChatDeltaEvent, cursor: eventCursor });
      const elapsed = performance.now() - lastDeltaFlushAt;
      if (lastDeltaFlushAt === 0 || elapsed >= DELTA_THROTTLE_MS) {
        flushDeltas();
      } else if (deltaTimer === null) {
        deltaTimer = window.setTimeout(flushDeltas, DELTA_THROTTLE_MS - elapsed);
      }
    });
    let resyncGen = 0;
    const stopResync = onResync(() => {
      const resyncId = ++resyncGen;
      const gen = chatGen.current;
      liveStatus.clear();
      metaEventRef.current = null;
      statusEventRef.current = null;
      queuedEventRef.current = null;
      laterEventRef.current = null;
      void loadList().catch(() => {});
      const signal = unmountAbortRef.current.signal;
      const activeChat = currentRef.current;
      const resynced = activeChat ? withDeadline(signal, RECOVERY_PROBE_TIMEOUT_MS, (s) => resyncChat(activeChat, s)) : undefined;
      if (activeChat && resynced) {
        const resyncKey = `resync:${activeChat}`;
        void resynced.then((outcome) => {
          if (!mountedRef.current || currentRef.current !== activeChat || chatGen.current !== gen || resyncId !== resyncGen) return;
          if (outcome === "failed") watchJobVisibility(resyncKey, activeChat, { persisted: true });
          else if (outcome === "ok") cancelRecovery(resyncKey);
        });
      }
      // Reconcile lingering `pendingJobs` whose `job.finished` was missed during disconnect (marked historical on reconnect),
      // including jobs with a persisted `watchJobVisibility` watcher that otherwise only calls `chat_show`.
      for (const [jobId, chatId] of pendingJobs.current) {
        if (pendingAdmission.current.has(jobId)) continue;
        void fetchJobWithDeadline(jobId, signal)
          .then(async (state) => {
            if (!mountedRef.current || !pendingJobs.current.has(jobId)) return;
            if ("job" in state && state.job?.status === "running") {
              if (state.job.progress) releaseJobPick(jobId, true);
              return;
            }
            pendingJobs.current.delete(jobId);
            cancelRecovery(jobId);
            const succeeded = "result" in state || ("job" in state && state.job?.status === "succeeded");
            releaseJobPick(jobId, succeeded);
            clearStartingIfIdle(chatId);
            const err =
              "error" in state
                ? state.error
                : "job" in state && state.job?.status === "failed"
                  ? state.job.error
                  : undefined;
            if (!err || isMissingJobError(err) || err.code === "cancelled" || err.reason === "unqueued") return;
            if (chatId === activeChat && resynced) await resynced;
            if (!mountedRef.current || currentRef.current !== chatId) return;
            if (!hasTurnErrorNote(itemsStore.getSnapshot(), err.message)) fail(new EngineCallError(err));
          })
          .catch(() => {
            if (mountedRef.current && pendingJobs.current.has(jobId) && currentRef.current === chatId) {
              watchJobVisibility(jobId, chatId);
            }
          });
      }
    });
    return () => {
      stop();
      stopResync();
      if (deltaTimer !== null) clearTimeout(deltaTimer);
      if (resyncTimer !== null) clearTimeout(resyncTimer);
    };
  }, [root, panel, loadList, resyncChat, reportJobFailure, fetchJobWithDeadline, fail, itemsStore, clearStarting, clearStartingIfIdle, releaseJobPick, cancelRecovery, watchJobVisibility]);

  // Clear staged agent/model selections if that agent was hidden, disabled, or removed.
  useEffect(() => {
    if (!visibleAgentSet) return;
    if (newAgent && !visibleAgentSet.has(newAgent)) setNewAgent(undefined);
    if (picked?.agent && !visibleAgentSet.has(picked.agent)) setPicked(undefined);
  }, [visibleAgentSet, newAgent, picked]);

  const chat = chats?.find((candidate) => candidate.id === current) ?? (loadedChat?.id === current ? loadedChat : undefined);
  // Project any queued agent/model/effort/speed overrides onto the open chat so the composer matches what runs next.
  const effectiveChat = useMemo(() => (chat ? effectiveChatConfig(chat, queued) : undefined), [chat, queued]);
  // A new chat starts on the model chosen last, of whichever agent is ready; else on the engine's default agent.
  const usual = ready.find((candidate) => candidate.default)?.name ?? ready.find((candidate) => !candidate.hidden)?.name ?? ready[0]?.name ?? agents[0]?.name;
  const activeNewAgent = newAgent && (!visibleAgentSet || visibleAgentSet.has(newAgent)) ? newAgent : undefined;
  const activePicked = picked && (!picked.agent || !visibleAgentSet || visibleAgentSet.has(picked.agent)) ? picked : undefined;
  const last = useMemo(
    () => (current || activeNewAgent ? undefined : lastModel(ready.filter((candidate) => !candidate.hidden && !candidate.needs).map(({ name }) => name), models)),
    [current, activeNewAgent, ready, models, activePicked],
  );
  const mine = activePicked && activePicked.chat === current ? activePicked : last && { agent: last.agent, model: last.id, effort: last.effort, speed: last.speed };
  // Another agent's model chosen in a chat: the chat moves to it with the next message.
  const moving = effectiveChat && mine?.agent && mine.agent !== effectiveChat.agent ? mine.agent : undefined;
  const agent = moving ?? effectiveChat?.agent ?? activeNewAgent ?? last?.agent ?? usual;
  const activeAgent = agents.find((candidate) => candidate.name === agent);
  const agentTitle = activeAgent?.title ?? agent ?? "the agent";
  const model = mine?.model ?? (moving ? undefined : effectiveChat?.model);
  // Another agent or model starts at its own effort and speed, as the engine does it.
  const resetOverrides = Boolean(moving || (mine?.model && mine.model !== effectiveChat?.model));
  const effort = mine?.effort !== undefined ? (mine.effort === "default" ? undefined : mine.effort) : resetOverrides ? undefined : effectiveChat?.effort;
  const speed = mine?.speed !== undefined ? (mine.speed === "default" ? undefined : mine.speed) : resetOverrides ? undefined : effectiveChat?.speed;

  // Listing starts the agent's program, so it waits until the menu is opened; the engine keeps the list a while. Only
  // ready, visible agents are offered in the picker; a chat already on a hidden agent keeps its button label via fallback.
  const chatAgent = chat?.agent;
  const listedAgents = useMemo(() => visiblePickerAgents(agents, chatAgent), [agents, chatAgent]);
  const loadModels = useCallback(() => {
    if (agent && activeAgent?.installed && !activeAgent.hidden) {
      client.run("chat_limits", { agent }).then(
        (result) => setLimits((known) => ({ ...known, [agent]: (result.data as { agents: { limits: AgentLimit[] }[] }).agents[0]?.limits ?? [] })),
        () => {},
      );
    }
    loadLists(listedAgents.map(({ name }) => name));
  }, [client, agent, activeAgent?.installed, activeAgent?.hidden, listedAgents, loadLists]);
  // The button names the model: an active visible agent whose models were never listed here has them asked now.
  useEffect(() => {
    if (agent && activeAgent?.installed && !activeAgent.hidden && !models[agent]) loadLists([agent]);
  }, [agent, activeAgent?.installed, activeAgent?.hidden, models, loadLists]);
  /** What the picker lists: undefined while none has answered yet. */
  const picker = useMemo(() => {
    const lists = listedAgents.map((each) => ({ each, list: models[each.name] }));
    const loaded = lists.flatMap(({ each, list }) => (Array.isArray(list) ? pickerModels(each, list) : []));
    const pending = lists.some(({ list }) => list === "loading" || list === undefined);
    return { models: loaded.length || !pending ? loaded : undefined, failed: !loaded.length && !pending && lists.some(({ list }) => list === "failed") };
  }, [listedAgents, models]);
  const ownModels = agent ? models[agent] : undefined;
  const ownList = Array.isArray(ownModels) ? ownModels : [];
  const shownModel = ownList.find((option) => option.id === model) ?? (model ? undefined : ownList.find((option) => option.default));
  const shownSpeed = validSpeed(shownModel, speed);
  const valueAgentListed = !agent || !agents.length || listedAgents.some((candidate) => candidate.name === agent);
  // Until the list is asked for (the menu opens), the chat's model by its id, or its agent on its default, as the
  // new-game dialog shows it: nothing is loading yet.
  const pickerValue =
    picker.models?.find((option) => option.agent === agent && option.id === shownModel?.id) ??
    (agent && shownModel ? pickerModels({ name: agent, title: agentTitle }, [shownModel])[0] : undefined) ??
    (agent ? pickerFallback(agent, agentTitle, model) : undefined);

  // Preloaded in the background for the active ready agent (and re-fetched after Skills/plugin changes) so `/` opens immediately.
  /** The installed plugins with commands, and the Skills on here, for the @ menu: read when it first opens. */
  const [mentions, setMentions] = useState<Mention[] | "loading" | "failed">();
  const mentionsSeq = useRef(0);
  const commandsSeq = useRef(0);
  useEffect(
    () =>
      onNewEvents((event) => {
        const target = (event.data as { project?: string }).project;
        const hitsProject =
          event.type === "plugin.changed" ||
          (event.type === "project.plugins" && target === root) ||
          (event.type === "skills.changed" && (!target || target === root));
        if (!hitsProject) return;
        mentionsSeq.current += 1;
        commandsSeq.current += 1;
        setMentions(undefined);
        setCommands({});
        if (event.type === "plugin.changed") void loadList().catch(() => {});
      }),
    [root, loadList],
  );
  const loadMentions = useCallback(() => {
    if (mentions) return;
    const seq = ++mentionsSeq.current;
    setMentions("loading");
    fetchMentions(client).then(
      (list) => {
        if (mentionsSeq.current === seq) setMentions(list);
      },
      () => {
        if (mentionsSeq.current === seq) setMentions("failed");
      },
    );
  }, [client, mentions]);
  const loadCommands = useCallback(() => {
    if (!agent || commands[agent]) return;
    const target = agent;
    const seq = commandsSeq.current;
    setCommands((known) => ({ ...known, [target]: "loading" }));
    client.run("chat_commands", { agent: target }).then(
      (result) => {
        if (commandsSeq.current === seq) setCommands((known) => ({ ...known, [target]: (result.data as { commands: ChatCommand[] }).commands }));
      },
      () => {
        if (commandsSeq.current === seq) setCommands((known) => ({ ...known, [target]: "failed" }));
      },
    );
  }, [client, agent, commands]);
  const agentReady = Boolean(agent && ready.some((candidate) => candidate.name === agent));
  const nativeAgent = agent === "pi" || agent === "claude" || agent === "codex";
  useEffect(() => {
    // Only preload `/` commands eagerly for built-in agents or an already-live session; cold ACP CLIs load on `/` so
    // opening a chat does not spawn a second parallel ACP subprocess alongside `chat_models`.
    if (agentReady && !commands[agent!] && (nativeAgent || (current && status !== "off"))) loadCommands();
  }, [agentReady, nativeAgent, current, status, agent, commands, loadCommands]);

  /**
   * `images`: data: URLs; the engine keeps them in the chat's folder. `focus`: the canvas board it is about;
   * `elements`: what was picked in the game. `skill`: save what the chat worked out as a Skill.
   */
  const isTargetActive = (target: string | null | undefined, resolvedId?: string): boolean => {
    if (resolvedId !== undefined) return currentRef.current === resolvedId;
    if (target === undefined) return true;
    return target === null ? currentRef.current === undefined : currentRef.current === target;
  };
  /** The chat shown, or a new one made for the first message. `target`: explicit chat ID, `null` for a new chat, or `undefined` to follow the active view. */
  const ensureChat = async (
    target?: string | null,
    onStarted?: (id: string) => void,
    submittedPicked?: PickedSelection,
  ): Promise<{ id: string; created: boolean }> => {
    if (typeof target === "string") return { id: target, created: false };
    if (target === undefined && currentRef.current) return { id: currentRef.current, created: false };
    const newKey = chatDraftKey(root, undefined, panel);
    const carriedPlan = readChatDraft(newKey).planning;
    const started = (
      await client.run("chat_start", {
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(shownSpeed ? { speed: shownSpeed } : {}),
        ...(panel ? { panel } : {}),
        ...(rememberedPermission ? { mode: rememberedPermission } : {}),
      })
    ).data as ChatSummary;
    if (carriedPlan) {
      writeChatDraft(chatDraftKey(root, started.id, panel), { planning: true });
      writeChatDraft(newKey, { planning: false });
    }
    seedStartedChat(root, started);
    if (pendingStart.current && !pendingStart.current.chat) pendingStart.current.chat = started.id;
    if (!mountedRef.current) return { id: started.id, created: true };
    setChats((list) => (list?.some((chat) => chat.id === started.id) ? list : [started, ...(list ?? [])]));
    // Only navigate to the newly started chat if the user is still on the new-chat view.
    if (currentRef.current === undefined) {
      userChose.current = true;
      onStarted?.(started.id);
      currentRef.current = started.id;
      setLoadedChat((prev) => (prev?.id === started.id ? prev : started));
      setNewAgent(undefined);
      setPicked((prev) => {
        if (!prev) return undefined;
        if (submittedPicked && prev === submittedPicked) return undefined;
        // Preserve any agent/model/effort change made on the new-chat view while `chat_start` was in flight.
        return prev.chat === undefined ? { ...prev, chat: started.id } : prev;
      });
      setCurrent(started.id);
    }
    return { id: started.id, created: true };
  };
  const applyAuthoritativeSummary = (updated: ChatSummary) => {
    applyChatCacheEvent({ type: "chat.changed", data: { project: root, chat: updated.id, summary: updated } });
    setChats((list) => list?.map((candidate) => (candidate.id === updated.id ? mergeChatSummary(candidate, updated) : candidate)));
    setLoadedChat((prev) => (prev?.id === updated.id ? mergeChatSummary(prev, updated) : prev));
  };
  const turnOverrides = (base: { agent: string; model?: string; effort?: string; speed?: string } | undefined) => {
    const movingAgent = base && mine?.agent && mine.agent !== base.agent ? mine.agent : undefined;
    const change = model && (movingAgent || model !== base?.model) ? model : undefined;
    // When switching back to a previously visited agent with no explicit override, send `"default"` so the engine matches the UI.
    const rawLevel = movingAgent ? (mine?.effort ?? "default") : mine?.effort;
    const level = rawLevel !== undefined && (movingAgent || (rawLevel === "default" ? base?.effort !== undefined : rawLevel !== base?.effort)) ? rawLevel : undefined;
    const rawTier = mine?.speed === "default" ? "default" : (validSpeed(shownModel, mine?.speed) ?? (movingAgent ? "default" : undefined));
    const tier = rawTier !== undefined && (movingAgent || (rawTier === "default" ? base?.speed !== undefined : rawTier !== base?.speed)) ? rawTier : undefined;
    return {
      ...(movingAgent ? { agent: movingAgent } : {}),
      ...(change ? { model: change } : {}),
      ...(level ? { effort: level } : {}),
      ...(tier ? { speed: tier } : {}),
    };
  };
  const [sentCount, setSentCount] = useState(0);
  /** `files`: other files the page uploaded, where the engine keeps them and their own names. */
  /** `extra`: the Skill is the selected pictures' style; a canvas document the message carries whole; `delivery` controls busy delivery (`queue`, `steer`, `interrupt`); `chat` locks the destination across async uploads. */
  const send = async (
    text: string,
    images: string[] = [],
    focus?: CanvasFocus,
    elements: PickedElement[] = [],
    skill = false,
    plan = false,
    files: { path: string; name: string }[] = [],
    extra: { style?: boolean; document?: string; delivery?: ChatDelivery; chat?: string | null; onStarted?: (id: string) => void } = {},
  ): Promise<string> => {
    userChose.current = true;
    const targetChat = extra.chat;
    const submittedFor = targetChat === null ? undefined : (targetChat ?? current);
    const submittedPicked = activePicked && activePicked.chat === submittedFor ? activePicked : undefined;
    if (isTargetActive(targetChat)) setFailed(undefined);
    const wasIdle = isTargetActive(targetChat) && statusRef.current !== "working" && statusRef.current !== "waiting";
    if (wasIdle) markStarting(submittedFor);
    let id: string | undefined;
    let jobId: string | undefined;
    const honorPendingStop = (chatId: string) => {
      if (pendingStart.current?.stop && pendingStart.current.chat === chatId) {
        pendingStart.current.stop = false;
        void client.run("chat_stop", { chat: chatId }).catch(() => {});
      }
    };
    try {
      const ensured = await ensureChat(targetChat, extra.onStarted, submittedPicked);
      id = ensured.id;
      if (!mountedRef.current) {
        // `chat_send` was never called: reject so the composer keeps the unsent persisted draft intact.
        throw new EngineCallError({ code: "cancelled", message: "Cancelled before it was sent.", retryable: true });
      }
      const rawBase = chatsRef.current?.find((candidate) => candidate.id === id) ?? (loadedChatRef.current?.id === id ? loadedChatRef.current : undefined);
      const base = rawBase ? effectiveChatConfig(rawBase, id === currentRef.current ? queuedRef.current : rawBase.queued) : undefined;
      // A newly created chat already received its initial agent/model/effort/speed in `chat_start`.
      const overrides = ensured.created ? {} : turnOverrides(base);
      // Its reply comes through the event stream; the job runs until the turn ends.
      const response = await client.call("chat_send", { text, chat: id, ...(images.length ? { images } : {}), ...(files.length ? { files: files.map((file) => file.path), names: files.map((file) => file.name) } : {}), ...overrides, ...(focus ? { board: focus.board, nodes: focus.nodes } : {}), ...(elements.length ? { elements } : {}), ...(skill ? { skill: true } : {}), ...(skill && extra.style ? { style: true } : {}), ...(extra.document ? { document: extra.document } : {}), ...(plan ? { plan: true } : {}), ...(extra.delivery ? { delivery: extra.delivery } : {}) }, { wait: 0 });
      if (!response.ok) {
        if ("error" in response) throw new EngineCallError(response.error);
        throw new Error("Could not send the message.");
      }
      const preAck = "job" in response && response.job?.id ? takeJobOutcome(preAckJobs.current, response.job.id) : undefined;
      if (!mountedRef.current) {
        honorPendingStop(id);
        // Only resolve after unmount when admission/completion is already confirmed; unconfirmed or failed jobs reject
        // so the composer keeps any persisted draft intact if preparation later fails.
        const confirmed =
          "result" in response ||
          ("job" in response &&
            Boolean(
              response.job &&
                preAck !== "failed" &&
                preAck !== "cancelled" &&
                (response.job.status === "succeeded" ||
                  preAck === "succeeded" ||
                  preAck === "admitted" ||
                  (response.job.status === "running" && Boolean(response.job.progress))),
            ));
        if (confirmed) return id;
        throw new EngineCallError({ code: "cancelled", message: "Cancelled before admission was confirmed.", retryable: true });
      }
      let admitted: AdmissionOutcome = "admitted";
      let needsVisibilityWatch: false | "persisted" | "probe" = false;
      let jobSucceeded = false;
      if ("job" in response && response.job?.id) {
        jobId = response.job.id;
        const sseSucceeded = preAck === "succeeded";
        const sseAdmitted = preAck === "admitted" || sseSucceeded;
        if (response.job.status === "failed" || preAck === "failed") {
          if (isTargetActive(targetChat, id)) clearStarting();
          const { error, ignored } = await readJobError(jobId, unmountAbortRef.current.signal);
          if (!ignored) throw error ?? new EngineCallError({ code: "failed", message: "Could not send the message.", retryable: false });
          if (!mountedRef.current) {
            honorPendingStop(id);
            return id;
          }
          admitted = "cancelled";
        } else if (response.job.status === "cancelled" || preAck === "cancelled") {
          if (isTargetActive(targetChat, id)) clearStarting();
          admitted = "cancelled";
        } else if (response.job.status === "succeeded" || sseSucceeded) {
          jobSucceeded = true;
          if (isTargetActive(targetChat, id)) clearStarting();
          if (!sseSucceeded) {
            ensureEventStream();
            needsVisibilityWatch = "persisted";
          }
        } else {
          pendingJobs.current.set(jobId, id);
          ensureEventStream();
          if (sseAdmitted) {
            admitted = "admitted";
          } else if (response.job.progress) {
            // Engine already admitted the message before HTTP 202 returned while SSE has not delivered `job.progress` yet:
            // clear the composer now and confirm visibility shortly.
            admitted = "admitted";
            needsVisibilityWatch = "persisted";
          } else {
            // Wait briefly for job-scoped admission (`job.progress`/`job.finished`) or immediate pre-turn rejection
            // (such as a delegation reservation conflict) so rejected sends preserve composer drafts and attachments.
            admitted = await new Promise<AdmissionOutcome>((resolve, reject) => {
              const timer = setTimeout(() => {
                pendingAdmission.current.delete(jobId!);
                resolve("timeout");
              }, 250);
              pendingAdmission.current.set(jobId!, { chat: id!, accept: resolve, reject, timer });
            });
            if (!mountedRef.current) {
              honorPendingStop(id);
              if (admitted === "admitted") return id;
              throw new EngineCallError({ code: "cancelled", message: "Cancelled before admission was confirmed.", retryable: true });
            }
            if (admitted === "timeout") needsVisibilityWatch = "probe";
          }
        }
      } else if ("result" in response) {
        // Synchronous completion without a background job: apply summary and reconcile transcript if SSE is behind.
        const data = response.result?.data as { chat?: ChatSummary } | undefined;
        if (data?.chat && typeof data.chat === "object") {
          applyAuthoritativeSummary(data.chat);
          if (isTargetActive(targetChat, id) && data.chat.status !== "working" && data.chat.status !== "waiting") clearStarting();
        }
        if (currentRef.current === id) {
          ensureEventStream();
          void resyncChat(id);
        }
      }
      honorPendingStop(id);
      if (admitted === "cancelled") return id;
      const watching = Boolean(jobId && needsVisibilityWatch && currentRef.current === id);
      if (!ensured.created && submittedPicked) {
        if (admitted === "admitted" && (!watching || jobSucceeded)) {
          setPicked((prev) => (prev === submittedPicked ? undefined : prev));
        } else if (jobId) {
          // Still awaiting SSE admission or snapshot recovery: release once this exact job reports progress, recovers, or settles.
          pendingJobPicks.current.set(jobId, submittedPicked);
        }
      }
      if (watching) watchJobVisibility(jobId!, id, { persisted: needsVisibilityWatch === "persisted" });
      if (isTargetActive(targetChat, id)) {
        setSentCount((count) => count + 1);
      }
      return id;
    } catch (cause) {
      if (jobId) pendingJobPicks.current.delete(jobId);
      if (!mountedRef.current) throw cause;
      if (wasIdle && isTargetActive(targetChat, id)) {
        clearStarting();
        setStopping(false);
      }
      if (isTargetActive(targetChat, id)) fail(cause);
      throw cause;
    }
  };
  const draftOverrides = current ? turnOverrides(effectiveChat) : {};
  const plans = Boolean(agents.find((candidate) => candidate.name === agent)?.plans);
  const permission: ChatPermissionMode = chat ? (chat.permission ?? (chat.auto ? "auto" : "accept-edits")) : (rememberedPermission ?? defaultPermission);
  const setPermission = (mode: ChatPermissionMode) => {
    setPlanning(false);
    keepPermissionChoice(mode);
    if (!current) return;
    void client
      .run("chat_mode", { chat: current, mode })
      .then((result) => {
        const updated = (result.data as { chat: ChatSummary }).chat;
        setChats((list) => list?.map((each) => (each.id === updated.id ? { ...each, auto: updated.auto, permission: updated.permission } : each)));
      })
      .catch(fail);
  };
  const canCompact = Boolean(
    agent === "claude" ||
      agent === "codex" ||
      agent === "pi" ||
      (agent && Array.isArray(commands[agent]) && commands[agent].some((command) => command.name === "compact")),
  );
  const openChat = (id: string | undefined) => {
    userChose.current = true;
    currentRef.current = id;
    setFailed(undefined);
    setCurrent(id);
    setFocusRequest((count) => count + 1);
  };
  const targetReady =
    current === undefined
      ? startFresh.current || chats !== undefined || userChose.current
      : Boolean(
          chats?.some((candidate) => candidate.id === current) ||
            (loadedChat?.id === current && !loadedChat.archivedAt && (loadedChat.panel ?? undefined) === panel),
        );
  return {
    agents,
    agentsLoaded,
    fresh: startFresh.current,
    targetReady,
    /** Agent/model/effort/speed overrides staged for the next composer message, matching what `send()` transmits. */
    draftOverrides,
    /** Plan mode is on, for an agent that has one; `plans`: the chat's agent has one. */
    planning: planning && plans,
    plans,
    setPlanning,
    canCompact,
    /** Unified native permission mode for the open (or pending new) chat. */
    permission,
    setPermission,
    ready,
    checkAgain,
    chats,
    chat,
    current,
    open: openChat,
    openDelegate: async (delegate: ChatDelegateRef) => {
      if (samePath(delegate.project, root)) {
        openChat(delegate.chat);
        return;
      }
      const listed = await listProjects().catch(() => []);
      const name = pathName(delegate.project);
      const exact = listed.find((each) => samePath(each.root, delegate.project));
      const sameName = listed.filter((each) => pathName(each.root) === name);
      if (!exact || sameName.length > 1) {
        setFailed(t("chat.delegateProjectAmbiguous", { project: delegate.projectName || name }));
        return;
      }
      navigate(`${projectPath({ name })}?chat=${encodeURIComponent(delegate.chat)}`);
    },
    stopDelegate: async (jobId: string) => {
      try {
        await engine.cancel(jobId);
      } catch (cause) {
        fail(cause);
      }
    },
    /** A new chat starts with the next message. */
    startNew: () => {
      userChose.current = true;
      currentRef.current = undefined;
      setFailed(undefined);
      setCurrent(undefined);
      // Back to the model chosen last.
      setNewAgent(undefined);
      setPicked(undefined);
      setFocusRequest((count) => count + 1);
    },
    focusRequest,
    root,
    panel,
    agent,
    agentTitle,
    chooseAgent: (name: string) => {
      setNewAgent(name);
      setPicked(undefined);
    },
    model,
    models: ownModels,
    /** The models the picker lists, its choice, and whether none could be listed. */
    picker: { ...picker, value: pickerValue, valueAgentListed },
    loadModels,
    /** The agent's subscription windows, once the model menu asked for them. */
    limits: agent ? (limits[agent] ?? []) : [],
    /** The `/` commands the agent runs here, once asked for. */
    commands: agent ? commands[agent] : undefined,
    loadCommands,
    mentions,
    loadMentions,
    chooseModel: (id: string) => setPicked({ chat: current, model: id }),
    /** A model from the picker, of this agent or (in a new chat) another, at the level and speed it was last used at. */
    pick: (option: PickerModel, level?: string, chosenSpeed?: string) => {
      if (!chat) setNewAgent(option.agent);
      // Include `agent` on new chats as well so mid-flight agent switches survive `ensureChat` rebinding cleanly.
      const chosenAgent = !effectiveChat || option.agent !== effectiveChat.agent ? { agent: option.agent } : {};
      setPicked({
        chat: current,
        ...chosenAgent,
        model: option.id,
        ...(level ? { effort: level === option.defaultEffort ? "default" : level } : {}),
        ...(chosenSpeed ? { speed: chosenSpeed === option.defaultSpeed ? "default" : chosenSpeed } : {}),
      });
    },
    /** How hard the model thinks: one of its `efforts`, or "default" for the agent's own. */
    effort,
    chooseEffort: (level: string) => setPicked({ chat: current, ...(mine?.agent ? { agent: mine.agent } : {}), ...(mine?.model ? { model: mine.model } : {}), ...(mine?.speed ? { speed: mine.speed } : {}), effort: level }),
    /** Speed tier for the model: one of its `speeds`, "standard", or undefined for the agent's own. */
    speed: shownSpeed,
    chooseSpeed: (tier: string) => setPicked({ chat: current, ...(mine?.agent ? { agent: mine.agent } : {}), ...(mine?.model ? { model: mine.model } : {}), ...(mine?.effort ? { effort: mine.effort } : {}), speed: tier }),
    itemsStore: itemsStore as ChatItemsStore,
    attention,
    loadingChat: loadingChat && !prefilled,
    quote,
    quoteText: (text: string) => setQuote({ text, at: Date.now() }),
    status,
    starting,
    stopping,
    failed,
    sentCount,
    send,
    stop: () => {
      if (stopping) return;
      setStopping(true);
      if (pendingStart.current) pendingStart.current.stop = true;
      const id = currentRef.current;
      if (!id) return;
      void client.run("chat_stop", { chat: id }).catch((cause: unknown) => {
        setStopping(false);
        fail(cause);
      });
    },
    queued,
    later,
    /** Sets a message to go later (`omg chat later`): `when` is 30m, 2h, 1d, 02:30 or limit. Rejects when it can't. */
    schedule: async (when: string, text?: string, options?: { chat?: string | null; onStarted?: (id: string) => void }): Promise<string> => {
      userChose.current = true;
      const targetChat = options?.chat;
      const submittedFor = targetChat === null ? undefined : (targetChat ?? current);
      const submittedPicked = activePicked && activePicked.chat === submittedFor ? activePicked : undefined;
      if (isTargetActive(targetChat)) setFailed(undefined);
      const { id } = await ensureChat(targetChat, options?.onStarted, submittedPicked);
      await client.run("chat_later", { when, chat: id, ...(text ? { text } : {}) });
      return id;
    },
    unschedule: (id: string) =>
      client.run("chat_unschedule", { id, chat: current }).then(
        () => true,
        (cause: unknown) => {
          fail(cause);
          return false;
        },
      ),
    unqueue: (id: string) =>
      client.run("chat_unqueue", { id, chat: current }).then(
        () => true,
        (cause: unknown) => {
          fail(cause);
          return false;
        },
      ),
    /** Promotes a queued message now: `"steer"` injects mid-turn without stopping, `"interrupt"` stops the active turn and goes next. */
    sendNow: (id: string, delivery?: ChatImmediateDelivery) => void client.run("chat_send_now", { id, chat: current, ...(delivery ? { delivery } : {}) }).catch(fail),
    answer: (question: string, reply: ChatAnswer) =>
      client.run("chat_answer", { question, answer: reply, chat: current }).then(
        () => true,
        (cause: unknown) => {
          fail(cause);
          return false;
        },
      ),
    /** Answers the agent's questions with choices, or skips them (undefined); false when the engine refused. */
    answerQuestions: (item: string, answers: ChatQuestionAnswers | undefined) =>
      client.run("chat_answer", { question: item, chat: current, ...(answers ? { answers } : { skip: true }) }).then(
        () => true,
        (cause: unknown) => {
          fail(cause);
          return false;
        },
      ),
    /** The person started answering: the recommended answers don't go in by themselves. */
    holdQuestions: (item: string) => void client.run("chat_answer", { question: item, chat: current, hold: true }).catch(() => {}),
    /** Undoes or redoes a turn's file changes; the item changes through the event stream. */
    undo: (item: string, direction: "undo" | "redo", conflicts?: "keep" | "overwrite") =>
      client.run(`chat_${direction}`, { item, chat: current, ...(conflicts ? { conflicts } : {}) }).then((result) => result.data as { changed: string[]; kept: string[] }),
    /** What a turn did to one file, line by line (`omg chat diff`). */
    diff: (item: string, file: string) => client.run("chat_diff", { item, file, chat: current }).then((result) => (result.data as { files: FileDiff[] }).files[0]!),
    /**
     * Goes back to the person's message `item` and sends it again, as `text` when given (`omg chat edit`). Rejects
     * with what stopped it (a file edited since: `conflicts` chooses); the turn then comes through the event stream.
     */
    edit: async (item: string, text?: string, conflicts?: "keep" | "overwrite") => {
      setFailed(undefined);
      const targetId = current;
      const submittedPicked = activePicked && activePicked.chat === targetId ? activePicked : undefined;
      // Held a moment, so what stops it before the turn starts comes back here.
      const response = await client.call(
        "chat_edit",
        {
          item,
          chat: targetId,
          ...(text !== undefined ? { text } : {}),
          ...(conflicts ? { conflicts } : {}),
          ...(plans ? { plan: planning } : {}),
          ...turnOverrides(effectiveChat),
        },
        { wait: 2000 },
      );
      if ("error" in response) throw new EngineCallError(response.error);
      if ("job" in response && response.job?.id) {
        const editJobId = response.job.id;
        const preAck = takeJobOutcome(preAckJobs.current, editJobId);
        if (response.job.status === "failed" || preAck === "failed") {
          const { error, ignored } = await readJobError(editJobId, unmountAbortRef.current.signal);
          if (!ignored) throw error ?? new EngineCallError({ code: "failed", message: "Could not edit the message.", retryable: false });
          return;
        }
        if (!mountedRef.current) return;
        if (response.job.status === "cancelled" || preAck === "cancelled") return;
        const sseSucceeded = preAck === "succeeded";
        if (response.job.status === "succeeded" || sseSucceeded) {
          if (submittedPicked) setPicked((prev) => (prev === submittedPicked ? undefined : prev));
          if (!sseSucceeded && targetId && currentRef.current === targetId) {
            ensureEventStream();
            watchJobVisibility(editJobId, targetId, { persisted: true });
          }
          return;
        }
        const sseAdmitted = preAck === "admitted";
        if (targetId) pendingJobs.current.set(editJobId, targetId);
        ensureEventStream();
        const watchEdit = Boolean(!sseAdmitted && targetId && currentRef.current === targetId);
        if (submittedPicked) {
          if (sseAdmitted) setPicked((prev) => (prev === submittedPicked ? undefined : prev));
          else pendingJobPicks.current.set(editJobId, submittedPicked);
        }
        if (watchEdit) watchJobVisibility(editJobId, targetId!, { persisted: Boolean(response.job.progress) });
      } else if ("result" in response) {
        if (!mountedRef.current) return;
        const data = response.result?.data as { chat?: ChatSummary } | undefined;
        if (data?.chat && typeof data.chat === "object") applyAuthoritativeSummary(data.chat);
        if (submittedPicked) setPicked((prev) => (prev === submittedPicked ? undefined : prev));
        if (targetId && currentRef.current === targetId) {
          ensureEventStream();
          void resyncChat(targetId);
        }
      }
    },
    rename: (id: string, title: string) => client.run("chat_rename", { title, chat: id }).then(() => undefined),
    archive: (id: string) => client.run("chat_archive", { chat: id }).then(() => undefined),
    /** The archived chats (`omg chat list --archived`), to bring back or delete. */
    archived: () => client.run("chats", { archived: true }).then((result) => (result.data as { chats: ChatSummary[] }).chats),
    restore: (id: string) => client.run("chat_archive", { chat: id, restore: true }).then(() => undefined),
    /** For good: asked first in the menu. */
    remove: (id: string) => client.run("chat_delete", { chat: id }, { yes: true }).then(() => undefined),
    /** What OhMyGame tells the chat's agent (`omg chat instructions`). */
    instructions: (id: string) => client.run("chat_instructions", { chat: id }).then((result) => result.data as ChatInstructions),
    /** Exports a chat transcript as redacted Markdown or structured JSON (`omg chat export`). */
    exportChat: (id: string, format: "markdown" | "json", scope: ChatExportScope = "all", includeFolded = false) =>
      client
        .run("chat_export", { chat: id, format, ...(scope !== "all" ? { scope } : {}), ...(includeFolded ? { includeFolded: true } : {}) })
        .then((result) => result.data as ChatExportData),
    /** A new chat with the conversation through the turn `item` is in; it is shown. */
    branch: (item: string) =>
      void client
        .run("chat_branch", { item, chat: current })
        .then((result) => {
          const branched = (result.data as { chat: ChatSummary }).chat;
          setChats((list) => [branched, ...(list ?? []).filter((each) => each.id !== branched.id)]);
          setCurrent(branched.id);
        })
        .catch(fail),
    fail,
  };
}

/** The chat's tab title: what its first message asked. */
export function chatTitle(state: ChatState): string {
  return state.chat?.title || t("chat.newConversation");
}

/** The chat panel's toolbar, as OhMyGame's: the history and a new conversation. */
export function ChatActions({
  state,
  sessionsSidebarOpen = false,
  onPinSessionsSidebar,
}: {
  state: ChatState;
  /** When true, the left sessions sidebar already lists conversations so the duplicate History popover stays hidden. */
  sessionsSidebarOpen?: boolean;
  /** Pins the conversation list into the left project sidebar on desktop. */
  onPinSessionsSidebar?: () => void;
}) {
  return (
    <div className="chat-header-actions">
      {/* As OhMyGame's: history is always there unless pinned open in the sidebar, disabled while loading and empty while there is none. */}
      {sessionsSidebarOpen ? null : <ChatHistory state={state} onPinSidebar={onPinSessionsSidebar} />}
      <IconButton size="sm" label={t("chat.newConversation")} onClick={state.startNew} disabled={!state.current}>
        <MessageSquarePlus size="sm" />
      </IconButton>
      {sessionsSidebarOpen ? <ChatMoreMenu state={state} /> : null}
    </div>
  );
}

const JUMP_SETTLE_MS = 160;
const JUMP_START_SETTLE_MS = 400;
const STOP_CONFIRM_MS = 1_500;

/** The chat panel, as OhMyGame's agent pane: the timeline, then a question waiting for an answer, then the composer. */
export function ChatPane({
  state,
  input,
  onOpenFile,
  fileLinks,
  fileVersions,
}: {
  state: ChatState;
  input: ReactNode;
  onOpenFile?: OpenFile;
  fileLinks?: ProjectFileLinkController;
  fileVersions?: ReadonlyMap<string, string>;
}) {
  const { chats, agents, failed } = state;
  const items = useChatItems(state);
  const paneRef = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLDivElement>(null);
  const scrollState = useRef(initialChatScrollState());
  const jumpTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopArmTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopArmedUntilRef = useRef(0);
  const [stopArmed, setStopArmed] = useState(false);
  // Scrolled well above the end: Back to latest shows above the question and composer at the bottom.
  const [behind, setBehind] = useState(false);
  const paneView = resolveChatPaneView({
    chatsLoaded: chats !== undefined,
    chatsCount: chats?.length ?? 0,
    agentsLoaded: state.agentsLoaded,
    readyAgentsCount: state.ready.length,
    hasTranscript: items.length > 0 || (state.current !== undefined && !state.loadingChat),
    hasError: Boolean(failed),
  });
  const readyPane = paneView === "pane";
  const timeline = useRef<HTMLDivElement>(null);
  const pick = useTextPick(timeline, t("chat.quote"), state.quoteText);
  const readMetrics = (element: HTMLDivElement): ChatScrollMetrics => ({
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    inputHeight: inputRef.current?.offsetHeight ?? 0,
  });
  const clearJumpTimer = useCallback(() => {
    if (jumpTimer.current !== undefined) {
      clearTimeout(jumpTimer.current);
      jumpTimer.current = undefined;
    }
  }, []);
  const pinBottom = useCallback((element: HTMLDivElement) => {
    const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    if (Math.abs(element.scrollTop - maxScrollTop) > 0.5) {
      element.scrollTop = element.scrollHeight;
    }
    scrollState.current = initialChatScrollState(element.scrollTop);
    setBehind(false);
  }, []);
  const syncScroll = useCallback(
    (element: HTMLDivElement) => {
      if (scrollState.current.following) {
        if (!scrollState.current.jumping) pinBottom(element);
        return;
      }
      const next = onChatResize(scrollState.current, readMetrics(element));
      scrollState.current = next;
      setBehind(next.behind);
    },
    [pinBottom],
  );
  const finishJump = useCallback(() => {
    clearJumpTimer();
    const element = body.current;
    if (element && scrollState.current.jumping) pinBottom(element);
  }, [clearJumpTimer, pinBottom]);
  const scheduleJumpSettle = (delay = JUMP_SETTLE_MS) => {
    clearJumpTimer();
    jumpTimer.current = setTimeout(finishJump, delay);
  };
  const interruptJump = () => {
    if (!scrollState.current.jumping) return;
    clearJumpTimer();
    const element = body.current;
    if (!element) return;
    const next = interruptChatJump(scrollState.current, readMetrics(element));
    scrollState.current = next;
    setBehind(next.behind);
  };
  const jumpToLatest = () => {
    const element = body.current;
    if (!element) return;
    const behavior = scrollMotion();
    if (behavior === "auto" || gapFromBottom(readMetrics(element)) <= CHAT_SCROLL_REPIN_GAP) {
      clearJumpTimer();
      pinBottom(element);
      return;
    }
    scrollState.current = { following: true, jumping: true, behind: false, prevScrollTop: element.scrollTop };
    setBehind(false);
    scheduleJumpSettle(JUMP_START_SETTLE_MS);
    element.scrollTo({ top: element.scrollHeight, behavior });
  };

  const disarmStop = useCallback(() => {
    if (stopArmTimer.current !== undefined) {
      clearTimeout(stopArmTimer.current);
      stopArmTimer.current = undefined;
    }
    if (stopArmedUntilRef.current !== 0) {
      stopArmedUntilRef.current = 0;
      setStopArmed(false);
    }
  }, []);
  const armStop = useCallback(() => {
    if (stopArmTimer.current !== undefined) clearTimeout(stopArmTimer.current);
    stopArmedUntilRef.current = performance.now() + STOP_CONFIRM_MS;
    setStopArmed(true);
    stopArmTimer.current = setTimeout(disarmStop, STOP_CONFIRM_MS);
  }, [disarmStop]);

  useEffect(() => clearJumpTimer, [clearJumpTimer]);
  useEffect(() => disarmStop, [disarmStop]);

  const active = state.status === "working" || state.status === "waiting" || state.starting;
  const lastTurnId = active ? (items.findLast((item) => item.kind === "user" && !item.steered)?.id ?? "") : "";
  useEffect(() => {
    disarmStop();
  }, [active, state.stopping, state.current, state.sentCount, state.status, lastTurnId, disarmStop]);
  useEffect(() => {
    if (!stopArmed) return;
    window.addEventListener("blur", disarmStop);
    return () => window.removeEventListener("blur", disarmStop);
  }, [stopArmed, disarmStop]);

  // Switching chats or sending a message from this composer follows the bottom again.
  useLayoutEffect(() => {
    clearJumpTimer();
    if (body.current) pinBottom(body.current);
    else {
      scrollState.current = initialChatScrollState();
      setBehind(false);
    }
  }, [state.current, state.sentCount, clearJumpTimer, pinBottom]);
  // Follow the bottom only when thread content changes, never on unrelated composer keystrokes or timer ticks.
  useLayoutEffect(() => {
    if (body.current) syncScroll(body.current);
  }, [items, failed, syncScroll]);
  // Keep the full-height scroll area padded clear of the anchored bottom composer and its right scrollbar gutter,
  // stay pinned to the bottom when resizing while following, and sync "Back to latest" when content grows or collapses.
  useLayoutEffect(() => {
    const pane = paneRef.current;
    const element = body.current;
    const slot = inputRef.current;
    const list = timeline.current;
    if (!pane || !element || !slot) return;
    let lastInputHeight = -1;
    let lastGutter = -1;
    const sync = () => {
      const inputHeight = slot.offsetHeight;
      const nextGutter = Math.max(8, element.offsetWidth - element.clientWidth);
      if (inputHeight !== lastInputHeight) {
        lastInputHeight = inputHeight;
        pane.style.setProperty("--chat-input-height", `${inputHeight}px`);
      }
      if (nextGutter !== lastGutter) {
        lastGutter = nextGutter;
        pane.style.setProperty("--chat-scrollbar-gutter", `${nextGutter}px`);
      }
      syncScroll(element);
    };
    sync();
    const sizes = new ResizeObserver(sync);
    sizes.observe(slot);
    sizes.observe(element);
    if (list) sizes.observe(list);
    element.addEventListener("scrollend", finishJump);
    return () => {
      sizes.disconnect();
      element.removeEventListener("scrollend", finishJump);
    };
  }, [readyPane, finishJump, syncScroll]);

  if (paneView === "error")
    return (
      <Empty
        fill
        tone="error"
        title={t("chat.loadFailed")}
        description={failed}
        action={
          <Button size="sm" variant="secondary" icon={<RefreshCw size="sm" />} onClick={state.checkAgain}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  if (paneView === "loading")
    return (
      <section className="agent-pane" aria-label={t("panels.chat")}>
        <div className="chat-empty-loading">
          <Loading />
        </div>
      </section>
    );
  if (paneView === "no-agent") return <NoAgent agents={agents} onCheck={state.checkAgain} />;
  const loadingTimeline = state.loadingChat || (chats === undefined && state.current === undefined && !state.fresh && !failed);
  const showLatest = behind && items.length > 0 && !stopArmed;
  const streaming = state.status === "working";
  return (
    <section
      ref={paneRef}
      className="agent-pane"
      tabIndex={-1}
      aria-label={t("panels.chat")}
      onPointerDown={() => {
        if (stopArmedUntilRef.current !== 0) disarmStop();
      }}
      onBlur={(event) => {
        if (stopArmedUntilRef.current !== 0 && !paneRef.current?.contains(event.relatedTarget as Node | null)) disarmStop();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") {
          if (stopArmedUntilRef.current !== 0) disarmStop();
          return;
        }
        if (event.repeat || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if (
          isComposing(event) ||
          document.querySelector('[aria-modal="true"]') ||
          document.querySelector(FLOATING_OVERLAY_SELECTOR) ||
          (event.target instanceof Element && event.target.closest(".questionnaire-card"))
        ) {
          disarmStop();
          return;
        }
        if (pick.open) {
          disarmStop();
          event.preventDefault();
          event.stopPropagation();
          pick.clear();
          return;
        }
        const waitingConfirm = state.status === "waiting" && items.some((item) => item.kind === "confirm" && !item.answer);
        if (!active || state.stopping || (waitingConfirm && !isEditableTarget(event.target))) {
          disarmStop();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (stopArmedUntilRef.current > performance.now()) {
          disarmStop();
          state.stop();
        } else {
          // Move focus off Back to latest before hiding it so focus never lands inside an aria-hidden button.
          if (event.target instanceof Element && event.target.closest(".chat-latest")) paneRef.current?.focus();
          armStop();
        }
      }}
    >
      <div
        ref={body}
        className="agent-body"
        onWheel={(event) => {
          if (event.deltaY < 0) interruptJump();
        }}
        onPointerDown={interruptJump}
        onScroll={(event) => {
          const next = onChatScroll(scrollState.current, readMetrics(event.currentTarget));
          scrollState.current = next;
          setBehind(next.behind);
          if (next.jumping) scheduleJumpSettle();
          else clearJumpTimer();
        }}
      >
        <div ref={timeline} className="timeline" aria-live="polite" onMouseUp={pick.onMouseUp}>
          {pick.button}
          {items.length ? (
            <Thread state={state} items={items} onOpenFile={onOpenFile} fileLinks={fileLinks} fileVersions={fileVersions} />
          ) : loadingTimeline ? (
            <ChatTimelineSkeleton />
          ) : null}
          {failed && !hasTurnErrorNote(items, failed) && <Event icon={DangerCircle} error wrap text={failed} />}
        </div>
      </div>
      <div ref={inputRef} className="chat-input">
        {input}
      </div>
      <div className={`chat-stop-hint${stopArmed ? " is-shown" : ""}`} role="status" aria-live="polite" aria-atomic="true">
        {stopArmed ? t("chat.stopAgain") : null}
      </div>
      <button
        type="button"
        className={`chat-latest${showLatest ? " is-shown" : ""}`}
        aria-label={t("chat.latest")}
        title={showLatest ? t("chat.latest") : undefined}
        aria-hidden={!showLatest}
        tabIndex={showLatest ? 0 : -1}
        onClick={(event) => {
          event.currentTarget.blur();
          jumpToLatest();
        }}
      >
        <ArrowDown size="sm" aria-hidden="true" />
        {streaming ? <span className="conversation-status-dot" aria-hidden="true" /> : null}
      </button>
    </section>
  );
}

/** Calm conversation-shaped placeholder for cold transcript loads; fades in after a brief delay so fast hits stay invisible. */
function ChatTimelineSkeleton() {
  return (
    <div className="chat-timeline-skeleton" role="status" aria-label={t("common.loading")}>
      <div className="chat-timeline-skeleton-user">
        <Skeleton width="52%" height={34} radius={12} />
      </div>
      <div className="chat-timeline-skeleton-agent">
        <Skeleton width="88%" height={13} radius={6} />
        <Skeleton width="74%" height={13} radius={6} />
        <Skeleton width="42%" height={13} radius={6} />
      </div>
      <div className="chat-timeline-skeleton-user">
        <Skeleton width="38%" height={34} radius={12} />
      </div>
      <div className="chat-timeline-skeleton-agent">
        <Skeleton width="80%" height={13} radius={6} />
        <Skeleton width="62%" height={13} radius={6} />
      </div>
    </div>
  );
}

/** The question waiting for an answer and the composer, which the chat panel and the floating bar take turns to hold. */
export function ChatInput({ state, autoFocus, focus, picks, asks }: { state: ChatState; autoFocus?: boolean; focus?: CanvasFocus; picks?: Picks; asks?: Asks }) {
  const { status, agentTitle } = state;
  const items = useChatStructuralItems(state);
  const busy = status === "working" || status === "waiting" || state.starting;
  const isWaiting = status === "waiting";
  const open = isWaiting ? items.filter((item): item is ChatItem & { kind: "confirm" } => item.kind === "confirm" && !item.answer) : [];
  const waiting = open[0];
  const asking = isWaiting ? items.find((item): item is ChatItem & { kind: "questions" } => item.kind === "questions" && !item.answers && !item.skipped) : undefined;
  // Blocking approvals or synchronous questions pause the agent until answered; Codex non-blocking `async` questions keep the turn running.
  const blockingPrompt = open.length > 0 || (isWaiting && items.some((item) => item.kind === "questions" && !item.answers && !item.skipped && !item.async));
  // OhMyGame's models run without the agent's own sign-in.
  const agent = state.agents.find((candidate) => candidate.name === state.agent);
  const needs = agent?.needs === "key" || (agent?.needs === "signIn" && !state.model?.startsWith("ohmygame/")) ? agent.needs : undefined;
  const questionDraftKey = asking ? `${state.root}\0${state.current ?? ""}:${asking.id}` : "";
  return (
    <>
      {waiting ? <Question item={waiting} agentTitle={agentTitle} more={open.length - 1} onAnswer={state.answer} /> : asking ? <Questions key={questionDraftKey} draftKey={questionDraftKey} item={asking} onAnswer={state.answerQuestions} onHold={state.holdQuestions} /> : null}
      {agent && needs ? <AgentSetup agent={agent} needs={needs} onCheck={state.checkAgain} /> : null}
      <Composer state={state} busy={busy} waiting={isWaiting} blockingPrompt={blockingPrompt} blocked={Boolean(needs) || !state.targetReady} autoFocus={Boolean(autoFocus && !items.length)} focus={focus} picks={picks} asks={asks} />
    </>
  );
}

/**
 * Above the composer while the chat's agent can't answer yet: Pi without a language model (sign in or add a key), or
 * Claude Code or Codex signed out (their own command, run in a terminal). What was typed stays until it can go.
 */
function AgentSetup({ agent, needs, onCheck }: { agent: Agent; needs: "signIn" | "key"; onCheck: () => void }) {
  if (needs === "key")
    return (
      <div className="chat-agent-setup">
        <Alert
          title={t("projects.keyMissing")}
          action={
            <>
              <Button size="sm" variant="primary" onClick={() => navigate("/settings/providers")}>
                {t("projects.keyMissingAdd")}
              </Button>
              <Button size="sm" onClick={() => navigate("/settings/agents")}>
                {t("projects.keyMissingAgents")}
              </Button>
            </>
          }
        >
          {t("projects.keyMissingHint")}
        </Alert>
      </div>
    );
  return (
    <div className="chat-agent-setup">
      <Alert
        title={t("chat.signedOut", { agent: agent.title })}
        action={
          <Button size="sm" onClick={onCheck}>
            {t("chat.checkAgain")}
          </Button>
        }
      >
        {agent.install ? <CopyCommand command={agent.install.signIn} /> : null}
        {t("chat.signedOutHint")}
      </Alert>
    </div>
  );
}

/** OhMyGame's approval card, above the composer while it waits. */
/** Neither Claude Code nor Codex is on this computer: how to get one, from their own install commands. */
function NoAgent({ agents, onCheck }: { agents: Agent[]; onCheck: () => void }) {
  return (
    <Empty
      fill
      title={t("chat.noAgent")}
      description={t("chat.noAgentHint")}
      action={
        <div className="agent-install">
          {agents.flatMap((agent) => (agent.install ? [<AgentInstall key={agent.name} title={agent.title} install={agent.install} />] : []))}
          <Button onClick={onCheck}>{t("chat.checkAgain")}</Button>
        </div>
      }
    />
  );
}

function mergeOne(before: ChatItem, incoming: ChatItem): ChatItem {
  // Never let a stale `running` client event overwrite a terminal tool state from the server snapshot,
  // except when a launch-only background helper upgrades into a tracked lifecycle (`task_started`).
  const upgradingLaunchHelper =
    before.kind === "tool" &&
    incoming.kind === "tool" &&
    isLaunchHelperStep(before.step) &&
    incoming.step?.action === "helper" &&
    incoming.step.helper?.mode === "tracked";
  if (before.kind === "tool" && incoming.kind === "tool" && before.status !== "running" && incoming.status === "running" && !upgradingLaunchHelper) return before;
  // Preserve overlaid live helper progress when a running tool item update arrives without ephemeral progress.
  if (before.kind === "tool" && incoming.kind === "tool" && incoming.status === "running" && before.helperProgress && !incoming.helperProgress) {
    return { ...incoming, helperProgress: before.helperProgress };
  }
  // Never regress an answered confirmation or question back to unanswered.
  if (before.kind === "confirm" && incoming.kind === "confirm" && before.answer !== undefined && incoming.answer === undefined) return before;
  if (before.kind === "questions" && incoming.kind === "questions" && (before.answers !== undefined || before.skipped) && incoming.answers === undefined && !incoming.skipped) return before;
  // A reply still streaming keeps the longer text when its item is resent shorter or empty.
  if (incoming.kind === "agent" && before.kind === "agent" && before.text.length > incoming.text.length && before.text.startsWith(incoming.text)) {
    return { ...incoming, text: before.text };
  }
  return incoming;
}

function upsert(list: ChatItem[], item: ChatItem): ChatItem[] {
  // Empty transient retry note signals that the retry recovered or ended (#977/#952).
  if (item.kind === "note" && item.about === "retrying" && !item.text) {
    return list.some((candidate) => candidate.id === item.id) ? list.filter((candidate) => candidate.id !== item.id) : list;
  }
  const incomingNum = Number(item.id);
  const last = list.length > 0 ? list[list.length - 1]! : undefined;
  // O(1) append fast-path for monotonically increasing item IDs.
  if (!last || (Number.isFinite(incomingNum) && incomingNum > Number(last.id))) {
    return [...list, item];
  }
  let index = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.id === item.id) {
      index = i;
      break;
    }
  }
  if (index < 0) return [...list, item].sort(byId);
  const next = [...list];
  next[index] = mergeOne(list[index]!, item);
  return next;
}

/**
 * Linear-time merge of an authoritative server snapshot (`read`) with newer SSE updates (`seen`).
 * When `keepSeen` is supplied, only items touched after the snapshot request began are replayed on top of `read`.
 */
function merge(read: ChatItem[], seen: ChatItem[], keepSeen?: (id: string) => boolean): ChatItem[] {
  if (seen.length === 0) return read;
  const map = new Map<string, ChatItem>();
  let lastId = -Infinity;
  let needsSort = false;
  for (const item of read) {
    const n = Number(item.id);
    if (n < lastId) needsSort = true;
    lastId = n;
    map.set(item.id, item);
  }
  for (const item of seen) {
    if (keepSeen && !keepSeen(item.id)) continue;
    if (item.kind === "note" && item.about === "retrying" && !item.text) {
      map.delete(item.id);
      continue;
    }
    const existing = map.get(item.id);
    if (existing) {
      map.set(item.id, mergeOne(existing, item));
    } else {
      const n = Number(item.id);
      if (n < lastId) needsSort = true;
      else lastId = n;
      map.set(item.id, item);
    }
  }
  const merged = Array.from(map.values());
  return needsSort ? merged.sort(byId) : merged;
}

const byId = (a: ChatItem, b: ChatItem) => Number(a.id) - Number(b.id);
