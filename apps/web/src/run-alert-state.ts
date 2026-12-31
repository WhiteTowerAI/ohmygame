// Pure state machine for per-project working/waiting/unread alerts and desktop badge counts.
import type { ChatItemEvent, ChatStatus, ChatStatusEvent, ChatSummary } from "@omg/protocol";

export type AlertKind = "question" | "failed" | "plan" | "finished";

export interface ReadBroadcast {
  where: string;
  /** Canonical project root when known, disambiguating projects that share a folder basename. */
  project?: string;
  /** When set, acknowledges only this chat on `where`; omitted acknowledges all chats on `where`. */
  chat?: string;
  id?: number;
}

export interface StatusOutcome {
  /** Non-empty when this window should alert/notify the user. */
  kind?: AlertKind;
  where?: string;
  /** True when a live, non-historical turn finished cleanly (including while the user was watching it). */
  completed?: true;
  /** Set when this focused window directly observed the alert, so background windows can clear their badge too. */
  readBroadcast?: ReadBroadcast;
}

export function normalizeAlertPath(route: string): string {
  const trimmed = route.length > 1 && route.endsWith("/") ? route.slice(0, -1) : route;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export function sameAlertPath(a: string, b: string): boolean {
  return normalizeAlertPath(a) === normalizeAlertPath(b);
}

/** Composite identity for a chat across projects, matching the engine's `key(project, id)`. */
export function alertChatKey(project: string, chat: string): string {
  return `${project}\0${chat}`;
}

export interface ProjectChatNotice {
  kind: "waiting" | "working" | "unread";
  /** Target chat to open when the pill is clicked, when a specific chat is known. */
  chatId?: string;
  /** Title of the target chat for tooltip context. */
  title?: string;
  /** Number of chats matching this notice scope and priority. */
  count: number;
  /** True when the notice points to a sibling chat rather than the currently selected one. */
  background: boolean;
}

/** Selects the highest-priority hidden or background chat notice for the project header pill. */
export function selectProjectChatNotice(input: {
  project: string;
  chatVisible: boolean;
  currentChatId?: string;
  currentStatus?: ChatStatus;
  currentAttention?: boolean;
  chats?: readonly Pick<ChatSummary, "id" | "title" | "status">[];
  unreadChats?: ReadonlySet<string>;
}): ProjectChatNotice | undefined {
  const { project, chatVisible, currentChatId, currentStatus, currentAttention, chats = [], unreadChats } = input;
  const others = chats.filter((each) => each.id !== currentChatId);

  if (chatVisible) {
    const waitingOthers = others.filter((each) => each.status === "waiting");
    if (waitingOthers.length) {
      return { kind: "waiting", chatId: waitingOthers[0]!.id, title: waitingOthers[0]!.title, count: waitingOthers.length, background: true };
    }
    const workingOthers = others.filter((each) => each.status === "working");
    if (workingOthers.length) {
      return { kind: "working", chatId: workingOthers[0]!.id, title: workingOthers[0]!.title, count: workingOthers.length, background: true };
    }
    if (unreadChats?.size) {
      const unreadOthers = others.filter((each) => unreadChats.has(alertChatKey(project, each.id)));
      if (unreadOthers.length) {
        return { kind: "unread", chatId: unreadOthers[0]!.id, title: unreadOthers[0]!.title, count: unreadOthers.length, background: true };
      }
    }
    return undefined;
  }

  const currentEntry = currentChatId ? chats.find((each) => each.id === currentChatId) : undefined;
  const currentIsWaiting = Boolean(currentAttention || currentStatus === "waiting");
  const currentIsWorking = currentStatus === "working";
  const waitingOthers = others.filter((each) => each.status === "waiting");
  if (currentIsWaiting || waitingOthers.length) {
    const target = currentIsWaiting ? { id: currentChatId, title: currentEntry?.title } : waitingOthers[0]!;
    return {
      kind: "waiting",
      ...(target.id ? { chatId: target.id } : {}),
      ...(target.title ? { title: target.title } : {}),
      count: (currentIsWaiting ? 1 : 0) + waitingOthers.length,
      background: !currentIsWaiting,
    };
  }
  const workingOthers = others.filter((each) => each.status === "working");
  if (currentIsWorking || workingOthers.length) {
    const target = currentIsWorking ? { id: currentChatId, title: currentEntry?.title } : workingOthers[0]!;
    return {
      kind: "working",
      ...(target.id ? { chatId: target.id } : {}),
      ...(target.title ? { title: target.title } : {}),
      count: (currentIsWorking ? 1 : 0) + workingOthers.length,
      background: !currentIsWorking,
    };
  }
  return undefined;
}

function chatIdOfKey(key: string): string {
  const sep = key.lastIndexOf("\0");
  return sep < 0 ? key : key.slice(sep + 1);
}

/** Tracks per-chat run alerts, viewed waiting prompts, cross-window read acknowledgements, and badge counts. */
export function createRunAlertTracker(pathOfProject: (root: string) => string) {
  const last = new Map<string, string>();
  const planned = new Set<string>();
  const failed = new Set<string>();
  const stopped = new Set<string>();
  const working = new Map<string, string>();
  const waiting = new Map<string, string>();
  const waitingEventId = new Map<string, number>();
  const seenWaiting = new Set<string>();
  const unread = new Map<string, { where: string; project: string; eventId?: number }>();
  // Highest acknowledged event ID per scope (`root:<project>` when exact project is known, else `path:<route>`),
  // preventing delayed erasures, reverse-order re-alerts, and collisions between distinct projects sharing a basename.
  const readWatermark = new Map<string, number>();
  const chatReadWatermark = new Map<string, number>();
  let latestEventId: number | undefined;
  let snapshotWatermark: number | undefined;

  const noteEventId = (id: number | undefined) => {
    if (id !== undefined && (latestEventId === undefined || id > latestEventId)) latestEventId = id;
  };

  const bumpWatermark = (map: Map<string, number>, key: string, id: number) => {
    const prev = map.get(key);
    if (prev === undefined || id > prev) map.set(key, id);
  };

  const scopeKey = (where: string, project?: string): string => (project !== undefined ? `root:${project}` : `path:${normalizeAlertPath(where)}`);

  const recordWatermark = (where: string, id: number | undefined, chat?: string, project?: string) => {
    if (id === undefined) return;
    const scope = scopeKey(where, project);
    if (chat !== undefined) bumpWatermark(chatReadWatermark, `${scope}\0${chat}`, id);
    else bumpWatermark(readWatermark, scope, id);
  };

  const watermarkFor = (where: string, chat: string, project?: string): number | undefined => {
    const scopes = project !== undefined ? [scopeKey(where), scopeKey(where, project)] : [scopeKey(where)];
    let highest: number | undefined;
    for (const scope of scopes) {
      for (const mark of [readWatermark.get(scope), chatReadWatermark.get(`${scope}\0${chat}`)]) {
        if (mark !== undefined && (highest === undefined || mark > highest)) highest = mark;
      }
    }
    return highest;
  };

  const deleteWatermarksForScope = (scope: string) => {
    readWatermark.delete(scope);
    const prefix = `${scope}\0`;
    for (const key of chatReadWatermark.keys()) {
      if (key.startsWith(prefix)) chatReadWatermark.delete(key);
    }
  };

  const applyStatus = ({ chat, project, status }: ChatStatusEvent, preserveMeta = false) => {
    const id = alertChatKey(project, chat);
    if (status === "working") {
      working.set(id, project);
      waiting.delete(id);
      if (!preserveMeta) {
        waitingEventId.delete(id);
        seenWaiting.delete(id);
      }
    } else if (status === "waiting") {
      waiting.set(id, project);
      working.delete(id);
    } else {
      working.delete(id);
      waiting.delete(id);
      if (!preserveMeta) {
        waitingEventId.delete(id);
        seenWaiting.delete(id);
      }
    }
  };

  const clearPath = (target: string, eventId?: number, chat?: string | null, projectRoot?: string): boolean => {
    // On the project route with no existing chat visible (e.g. Chat panel hidden or composing a new chat): leave background chats untouched.
    if (chat === null) return false;
    recordWatermark(target, eventId, chat, projectRoot);
    let changed = false;
    for (const [id, entry] of unread) {
      if (projectRoot !== undefined ? entry.project !== projectRoot : !sameAlertPath(entry.where, target)) continue;
      if (chat !== undefined && chatIdOfKey(id) !== chat) continue;
      if (eventId !== undefined && entry.eventId !== undefined && entry.eventId > eventId) continue;
      unread.delete(id);
      changed = true;
    }
    for (const [id, project] of waiting) {
      if (seenWaiting.has(id)) continue;
      if (projectRoot !== undefined ? project !== projectRoot : !sameAlertPath(pathOfProject(project), target)) continue;
      if (chat !== undefined && chatIdOfKey(id) !== chat) continue;
      const chatEventId = waitingEventId.get(id);
      if (eventId !== undefined && chatEventId !== undefined && chatEventId > eventId) continue;
      seenWaiting.add(id);
      changed = true;
    }
    return changed;
  };

  const onItem = ({ chat, project, item }: ChatItemEvent): void => {
    const id = alertChatKey(project, chat);
    if (item.kind === "plan") planned.add(id);
    if (item.kind === "note" && (item.about === "error" || item.about === "limit" || item.about === "signedOut")) failed.add(id);
    if (item.kind === "note" && item.about === "stopped") stopped.add(id);
  };

  const onStatus = (
    statusEvent: ChatStatusEvent,
    options: { historical?: boolean; eventId?: number; lookingAt?: string; viewingChat?: string | null; viewingProject?: string } = {},
  ): StatusOutcome => {
    const { chat, project, status } = statusEvent;
    const id = alertChatKey(project, chat);
    noteEventId(options.eventId);
    // Ignore historical replays at or older than the authoritative `status` snapshot watermark so delayed replays cannot resurrect stale state.
    if (options.historical && snapshotWatermark !== undefined && options.eventId !== undefined && options.eventId <= snapshotWatermark) {
      return {};
    }
    const before = last.get(id);
    last.set(id, status);
    applyStatus(statusEvent);
    if (status === "waiting" && options.eventId !== undefined) waitingEventId.set(id, options.eventId);
    const where = pathOfProject(project);
    const lookingAtRoute =
      options.lookingAt !== undefined &&
      (options.viewingProject !== undefined ? options.viewingProject === project : sameAlertPath(options.lookingAt, where));
    const lookingHere = lookingAtRoute && (options.viewingChat === undefined || options.viewingChat === chat);
    if (options.historical) {
      if (status === "waiting" && lookingHere) seenWaiting.add(id);
      return {};
    }

    const finished = status === "idle" && before === "working";
    const crashed = status === "off" && before === "working" && failed.has(id);
    const kind: AlertKind | undefined =
      status === "waiting"
        ? "question"
        : (finished && failed.has(id)) || crashed
          ? "failed"
          : finished && planned.has(id)
            ? "plan"
            : finished
              ? "finished"
              : undefined;
    const wasStopped = stopped.has(id);
    if (status === "idle" || status === "off") {
      planned.delete(id);
      failed.delete(id);
      stopped.delete(id);
    }
    if (!kind) {
      // Only a fresh turn or a resolved question supersedes an unread completion; an idle `off` shutdown must not erase it.
      if (status === "working" || (status === "idle" && before === "waiting")) {
        unread.delete(id);
      }
      return {};
    }

    const completed = (kind === "finished" || kind === "plan") && !wasStopped ? (true as const) : undefined;
    const watermark = watermarkFor(where, chat, project);
    const alreadyRead = options.eventId !== undefined && watermark !== undefined && options.eventId <= watermark;
    if (lookingHere || alreadyRead) {
      unread.delete(id);
      if (kind === "question") seenWaiting.add(id);
      const viewedChat = typeof options.viewingChat === "string" ? options.viewingChat : undefined;
      const viewedProject = options.viewingProject !== undefined ? project : undefined;
      if (lookingHere) recordWatermark(where, options.eventId, viewedChat, viewedProject);
      return {
        where,
        ...(completed ? { completed } : {}),
        ...(lookingHere
          ? {
              readBroadcast: {
                where,
                ...(viewedProject !== undefined ? { project: viewedProject } : {}),
                ...(viewedChat !== undefined ? { chat: viewedChat } : {}),
                ...(options.eventId !== undefined ? { id: options.eventId } : {}),
              },
            }
          : {}),
      };
    }

    if (kind === "question") {
      // A new question supersedes any earlier unread completion on the same chat so it never double-counts the badge.
      unread.delete(id);
      seenWaiting.delete(id);
    } else {
      unread.set(id, { where, project, ...(options.eventId !== undefined ? { eventId: options.eventId } : {}) });
    }
    return { kind, where, ...(completed ? { completed } : {}) };
  };

  const onProjectRenamed = (from: string, to: string, lookingAt?: string, viewingChat?: string | null, viewingProject?: string): boolean => {
    if (!from || !to || from === to) return false;
    const oldPrefix = `${from}\0`;
    const newPrefix = `${to}\0`;
    const renameKey = (key: string) => (key.startsWith(oldPrefix) ? `${newPrefix}${key.slice(oldPrefix.length)}` : undefined);
    const rekeySet = (set: Set<string>) => {
      const moved: [string, string][] = [];
      for (const key of set) {
        const next = renameKey(key);
        if (next) moved.push([key, next]);
      }
      for (const [prev, next] of moved) {
        set.delete(prev);
        set.add(next);
      }
      return moved.length > 0;
    };
    const rekeyMap = <T,>(map: Map<string, T>, mapValue: (value: T) => T) => {
      const moved: [string, string, T][] = [];
      for (const [key, value] of map) {
        const next = renameKey(key);
        if (next) moved.push([key, next, mapValue(value)]);
      }
      for (const [prev, next, value] of moved) {
        map.delete(prev);
        map.set(next, value);
      }
      return moved.length > 0;
    };

    const oldWhere = pathOfProject(from);
    const newWhere = pathOfProject(to);
    rekeyMap(last, (value) => value);
    rekeySet(planned);
    rekeySet(failed);
    rekeySet(stopped);
    const movedWorking = rekeyMap(working, () => to);
    const movedWaiting = rekeyMap(waiting, () => to);
    rekeyMap(waitingEventId, (value) => value);
    rekeySet(seenWaiting);
    const movedUnread = rekeyMap(unread, (entry) => ({ ...entry, where: newWhere, project: to }));
    deleteWatermarksForScope(scopeKey(oldWhere, from));
    const otherSharesOldWhere =
      [...working.values(), ...waiting.values()].some((project) => sameAlertPath(pathOfProject(project), oldWhere)) ||
      [...unread.values()].some((entry) => sameAlertPath(entry.where, oldWhere));
    if (!otherSharesOldWhere) deleteWatermarksForScope(scopeKey(oldWhere));

    let changed = movedWorking || movedWaiting || movedUnread;
    if (changed && lookingAt !== undefined && clearPath(lookingAt, undefined, viewingChat, viewingProject === from ? to : viewingProject)) changed = true;
    return changed;
  };

  const onResync = (): void => {
    // Retain working, waiting, unread, and seenWaiting provisionally until `hydrate()` reconciles them,
    // avoiding false idle flickers while resetting event-ID-scoped state for a potential new engine boot.
    last.clear();
    planned.clear();
    failed.clear();
    stopped.clear();
    waitingEventId.clear();
    readWatermark.clear();
    chatReadWatermark.clear();
    latestEventId = undefined;
    snapshotWatermark = undefined;
  };

  const hydrate = (
    active: readonly ChatStatusEvent[],
    buffered: readonly (ChatStatusEvent | { event: ChatStatusEvent; id?: number })[],
    lookingAt?: string,
    snapshotEventId?: number,
    viewingChat?: string | null,
    viewingProject?: string,
  ): void => {
    snapshotWatermark = snapshotEventId;
    last.clear();
    working.clear();
    waiting.clear();
    const isViewing = (project: string, chat: string) =>
      lookingAt !== undefined &&
      viewingChat !== null &&
      (viewingProject !== undefined ? viewingProject === project : sameAlertPath(pathOfProject(project), lookingAt)) &&
      (viewingChat === undefined || viewingChat === chat);
    // Rebuilding from a snapshot + live buffer must not clear `seenWaiting` or `waitingEventId` for chats already tracked in flight,
    // nor erase an unseen completion when `active` held `"working"` and `buffered` transitioned it to `"idle"`.
    for (const entry of active) {
      const id = alertChatKey(entry.project, entry.chat);
      applyStatus(entry, true);
      last.set(id, entry.status);
    }
    for (const item of buffered) {
      const entry = "event" in item ? item.event : item;
      const eventId = "event" in item ? item.id : undefined;
      const id = alertChatKey(entry.project, entry.chat);
      const before = last.get(id);
      applyStatus(entry, true);
      last.set(id, entry.status);
      if (entry.status === "idle" && before === "working" && !isViewing(entry.project, entry.chat) && !unread.has(id)) {
        const where = pathOfProject(entry.project);
        const watermark = watermarkFor(where, entry.chat, entry.project);
        const alreadyRead = eventId !== undefined && watermark !== undefined && eventId <= watermark;
        if (!alreadyRead) {
          unread.set(id, { where, project: entry.project, ...(eventId !== undefined ? { eventId } : {}) });
        }
      }
    }
    // Only chats STILL actively working or waiting after replaying the full buffer supersede unread completions.
    for (const id of working.keys()) unread.delete(id);
    for (const id of waiting.keys()) unread.delete(id);
    for (const id of seenWaiting) {
      if (!waiting.has(id)) seenWaiting.delete(id);
    }
    for (const id of waitingEventId.keys()) {
      if (!waiting.has(id)) waitingEventId.delete(id);
    }
    if (lookingAt !== undefined && viewingChat !== null) {
      for (const [id, project] of waiting) {
        if (!isViewing(project, chatIdOfKey(id))) continue;
        seenWaiting.add(id);
      }
    }
  };

  const badgeCount = (): number => {
    let unseenWaiting = 0;
    for (const id of waiting.keys()) {
      if (!seenWaiting.has(id)) unseenWaiting++;
    }
    return unseenWaiting + unread.size;
  };

  const clearAll = (): void => {
    last.clear();
    planned.clear();
    failed.clear();
    stopped.clear();
    working.clear();
    waiting.clear();
    waitingEventId.clear();
    seenWaiting.clear();
    unread.clear();
    readWatermark.clear();
    chatReadWatermark.clear();
    latestEventId = undefined;
    snapshotWatermark = undefined;
  };

  return {
    working,
    waiting,
    unread,
    lastEventId: () => latestEventId,
    onItem,
    onStatus,
    clearPath,
    onProjectRenamed,
    onResync,
    hydrate,
    badgeCount,
    clearAll,
  };
}

export type RunActivityStatus = "waiting" | "working" | "unread";

export interface RunAlertSets {
  working: ReadonlySet<string>;
  waiting: ReadonlySet<string>;
  unread: ReadonlySet<string>;
}

/** Live activity status for a single project root (`waiting > working > unread`). */
export function projectRunStatus(alerts: RunAlertSets, root: string): RunActivityStatus | undefined {
  return alerts.waiting.has(root) ? "waiting" : alerts.working.has(root) ? "working" : alerts.unread.has(root) ? "unread" : undefined;
}

/** Highest-priority live activity across one or more project roots (`waiting > working > unread`). */
export function aggregateRunStatus(alerts: RunAlertSets, roots: Iterable<string>): RunActivityStatus | undefined {
  let working = false;
  let unread = false;
  for (const root of roots) {
    if (alerts.waiting.has(root)) return "waiting";
    if (alerts.working.has(root)) working = true;
    else if (alerts.unread.has(root)) unread = true;
  }
  return working ? "working" : unread ? "unread" : undefined;
}

/** Maps an aggregate Studio run state (`waiting > working > unread`) to a `<Tabs>` attention dot tone. */
export function studioAttentionTone(status: RunActivityStatus | undefined): "warning" | "working" | "accent" | undefined {
  return status === "waiting" ? "warning" : status === "working" ? "working" : status === "unread" ? "accent" : undefined;
}
