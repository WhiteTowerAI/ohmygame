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
    if (status === "working") {
      working.set(chat, project);
      waiting.delete(chat);
      if (!preserveMeta) {
        waitingEventId.delete(chat);
        seenWaiting.delete(chat);
      }
    } else if (status === "waiting") {
      waiting.set(chat, project);
      working.delete(chat);
    } else {
      working.delete(chat);
      waiting.delete(chat);
      if (!preserveMeta) {
        waitingEventId.delete(chat);
        seenWaiting.delete(chat);
      }
    }
  };

  const clearPath = (target: string, eventId?: number): boolean => {
    recordWatermark(target, eventId);
    let changed = false;
    for (const [chat, entry] of unread) {
      if (!sameAlertPath(entry.where, target)) continue;
      if (eventId !== undefined && entry.eventId !== undefined && entry.eventId > eventId) continue;
      unread.delete(chat);
      changed = true;
    }
    for (const [chat, project] of waiting) {
      if (seenWaiting.has(chat) || !sameAlertPath(pathOfProject(project), target)) continue;
      const chatEventId = waitingEventId.get(chat);
      if (eventId !== undefined && chatEventId !== undefined && chatEventId > eventId) continue;
      seenWaiting.add(chat);
      changed = true;
    }
    return changed;
  };

  const onItem = ({ chat, item }: ChatItemEvent): void => {
    if (item.kind === "plan") planned.add(chat);
    if (item.kind === "note" && (item.about === "error" || item.about === "limit" || item.about === "signedOut")) failed.add(chat);
  };

  const onStatus = (
    statusEvent: ChatStatusEvent,
    options: { historical?: boolean; eventId?: number; lookingAt?: string } = {},
  ): StatusOutcome => {
    const { chat, project, status } = statusEvent;
    noteEventId(options.eventId);
    const before = last.get(chat);
    last.set(chat, status);
    applyStatus(statusEvent);
    if (status === "waiting" && options.eventId !== undefined) waitingEventId.set(chat, options.eventId);
    const where = pathOfProject(project);
    const lookingHere = options.lookingAt !== undefined && sameAlertPath(options.lookingAt, where);
    if (options.historical) {
      if (status === "waiting" && lookingHere) seenWaiting.add(chat);
      return {};
    }

    const finished = status === "idle" && before === "working";
    const crashed = status === "off" && before === "working" && failed.has(chat);
    const kind: AlertKind | undefined =
      status === "waiting"
        ? "question"
        : (finished && failed.has(chat)) || crashed
          ? "failed"
          : finished && planned.has(chat)
            ? "plan"
            : finished
              ? "finished"
              : undefined;
    if (status === "idle" || status === "off") {
      planned.delete(chat);
      failed.delete(chat);
    }
    if (!kind) {
      // Only a fresh turn or a resolved question supersedes an unread completion; an idle `off` shutdown must not erase it.
      if (status === "working" || (status === "idle" && before === "waiting")) {
        unread.delete(chat);
      }
      return {};
    }

    const watermark = readWatermark.get(normalizeAlertPath(where));
    const alreadyRead = options.eventId !== undefined && watermark !== undefined && options.eventId <= watermark;
    if (lookingHere || alreadyRead) {
      unread.delete(chat);
      if (kind === "question") seenWaiting.add(chat);
      if (lookingHere) recordWatermark(where, options.eventId);
      return {
        where,
        ...(lookingHere ? { readBroadcast: { where, ...(options.eventId !== undefined ? { id: options.eventId } : {}) } } : {}),
      };
    }

    if (kind === "question") seenWaiting.delete(chat);
    else unread.set(chat, { where, project, ...(options.eventId !== undefined ? { eventId: options.eventId } : {}) });
    return { kind, where };
  };

  const onProjectRenamed = (from: string, to: string, lookingAt?: string): boolean => {
    const oldWhere = pathOfProject(from);
    const newWhere = pathOfProject(to);
    let changed = false;
    for (const [chat, entry] of unread) {
      if (entry.project === from || sameAlertPath(entry.where, oldWhere)) {
        unread.set(chat, { ...entry, where: newWhere, project: to });
        changed = true;
      }
    }
    if (changed && lookingAt !== undefined) clearPath(lookingAt);
    return changed;
  };

  const onResync = (): void => {
    last.clear();
    planned.clear();
    failed.clear();
    working.clear();
    waiting.clear();
    readWatermark.clear();
    latestEventId = undefined;
  };

  const hydrate = (active: readonly ChatStatusEvent[], buffered: readonly ChatStatusEvent[], lookingAt?: string): void => {
    working.clear();
    waiting.clear();
    // Rebuilding from a snapshot + live buffer must not clear `seenWaiting` or `waitingEventId` for chats already tracked in flight.
    for (const entry of active) {
      applyStatus(entry, true);
      last.set(entry.chat, entry.status);
    }
    for (const entry of buffered) {
      applyStatus(entry, true);
      last.set(entry.chat, entry.status);
    }
    for (const chat of seenWaiting) {
      if (!waiting.has(chat)) seenWaiting.delete(chat);
    }
    for (const chat of waitingEventId.keys()) {
      if (!waiting.has(chat)) waitingEventId.delete(chat);
    }
    if (lookingAt !== undefined) {
      for (const [chat, project] of waiting) {
        if (sameAlertPath(pathOfProject(project), lookingAt)) seenWaiting.add(chat);
      }
    }
  };

  const badgeCount = (): number => {
    let unseenWaiting = 0;
    for (const chat of waiting.keys()) {
      if (!seenWaiting.has(chat)) unseenWaiting++;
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
