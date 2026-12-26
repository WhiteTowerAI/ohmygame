// Pure state machine for per-project working/waiting/unread alerts and desktop badge counts.
import type { ChatItemEvent, ChatStatusEvent } from "@omg/protocol";

export type AlertKind = "question" | "failed" | "plan" | "finished";

export interface ReadBroadcast {
  where: string;
  id?: number;
}

export interface StatusOutcome {
  /** Non-empty when this window should alert/notify the user. */
  kind?: AlertKind;
  where?: string;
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

/** Tracks per-chat run alerts, viewed waiting prompts, cross-window read acknowledgements, and badge counts. */
export function createRunAlertTracker(pathOfProject: (root: string) => string) {
  const last = new Map<string, string>();
  const planned = new Set<string>();
  const failed = new Set<string>();
  const working = new Map<string, string>();
  const waiting = new Map<string, string>();
  const waitingEventId = new Map<string, number>();
  const seenWaiting = new Set<string>();
  const unread = new Map<string, { where: string; project: string; eventId?: number }>();
  // Highest acknowledged event ID per normalized project route, preventing both delayed erasures and reverse-order re-alerts.
  const readWatermark = new Map<string, number>();
  let latestEventId: number | undefined;
  let snapshotWatermark: number | undefined;

  const noteEventId = (id: number | undefined) => {
    if (id !== undefined && (latestEventId === undefined || id > latestEventId)) latestEventId = id;
  };

  const recordWatermark = (where: string, id: number | undefined) => {
    if (id === undefined) return;
    const key = normalizeAlertPath(where);
    const prev = readWatermark.get(key);
    if (prev === undefined || id > prev) readWatermark.set(key, id);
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

  const clearPath = (target: string, eventId?: number): boolean => {
    recordWatermark(target, eventId);
    let changed = false;
    for (const [id, entry] of unread) {
      if (!sameAlertPath(entry.where, target)) continue;
      if (eventId !== undefined && entry.eventId !== undefined && entry.eventId > eventId) continue;
      unread.delete(id);
      changed = true;
    }
    for (const [id, project] of waiting) {
      if (seenWaiting.has(id) || !sameAlertPath(pathOfProject(project), target)) continue;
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
  };

  const onStatus = (
    statusEvent: ChatStatusEvent,
    options: { historical?: boolean; eventId?: number; lookingAt?: string } = {},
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
    const lookingHere = options.lookingAt !== undefined && sameAlertPath(options.lookingAt, where);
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
    if (status === "idle" || status === "off") {
      planned.delete(id);
      failed.delete(id);
    }
    if (!kind) {
      // Only a fresh turn or a resolved question supersedes an unread completion; an idle `off` shutdown must not erase it.
      if (status === "working" || (status === "idle" && before === "waiting")) {
        unread.delete(id);
      }
      return {};
    }

    const watermark = readWatermark.get(normalizeAlertPath(where));
    const alreadyRead = options.eventId !== undefined && watermark !== undefined && options.eventId <= watermark;
    if (lookingHere || alreadyRead) {
      unread.delete(id);
      if (kind === "question") seenWaiting.add(id);
      if (lookingHere) recordWatermark(where, options.eventId);
      return {
        where,
        ...(lookingHere ? { readBroadcast: { where, ...(options.eventId !== undefined ? { id: options.eventId } : {}) } } : {}),
      };
    }

    if (kind === "question") {
      // A new question supersedes any earlier unread completion on the same chat so it never double-counts the badge.
      unread.delete(id);
      seenWaiting.delete(id);
    } else {
      unread.set(id, { where, project, ...(options.eventId !== undefined ? { eventId: options.eventId } : {}) });
    }
    return { kind, where };
  };

  const onProjectRenamed = (from: string, to: string, lookingAt?: string): boolean => {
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
    const movedWorking = rekeyMap(working, () => to);
    const movedWaiting = rekeyMap(waiting, () => to);
    rekeyMap(waitingEventId, (value) => value);
    rekeySet(seenWaiting);
    const movedUnread = rekeyMap(unread, (entry) => ({ ...entry, where: newWhere, project: to }));
    readWatermark.delete(normalizeAlertPath(oldWhere));

    let changed = movedWorking || movedWaiting || movedUnread;
    if (changed && lookingAt !== undefined && clearPath(lookingAt)) changed = true;
    return changed;
  };

  const onResync = (): void => {
    // Retain working, waiting, unread, and seenWaiting provisionally until `hydrate()` reconciles them,
    // avoiding false idle flickers while resetting event-ID-scoped state for a potential new engine boot.
    last.clear();
    planned.clear();
    failed.clear();
    waitingEventId.clear();
    readWatermark.clear();
    latestEventId = undefined;
    snapshotWatermark = undefined;
  };

  const hydrate = (active: readonly ChatStatusEvent[], buffered: readonly ChatStatusEvent[], lookingAt?: string, snapshotEventId?: number): void => {
    snapshotWatermark = snapshotEventId;
    last.clear();
    working.clear();
    waiting.clear();
    // Rebuilding from a snapshot + live buffer must not clear `seenWaiting` or `waitingEventId` for chats already tracked in flight.
    for (const list of [active, buffered]) {
      for (const entry of list) {
        const id = alertChatKey(entry.project, entry.chat);
        applyStatus(entry, true);
        last.set(id, entry.status);
        if (entry.status === "working" || entry.status === "waiting") unread.delete(id);
      }
    }
    for (const id of seenWaiting) {
      if (!waiting.has(id)) seenWaiting.delete(id);
    }
    for (const id of waitingEventId.keys()) {
      if (!waiting.has(id)) waitingEventId.delete(id);
    }
    if (lookingAt !== undefined) {
      for (const [id, project] of waiting) {
        if (sameAlertPath(pathOfProject(project), lookingAt)) seenWaiting.add(id);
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
    working.clear();
    waiting.clear();
    waitingEventId.clear();
    seenWaiting.clear();
    unread.clear();
    readWatermark.clear();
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
