// A run's end, as OhMyGame's (agent-notifications.ts): when a chat's agent finishes a turn or asks the person
// something while they aren't in that project (another project, another tab, the window in the back), a notification
// that opens the project, and a short sound when Settings › General asks for one. Several tabs of the page hear the
// same event; the first one to claim it alerts.
import type { ChatItemEvent, ChatStatusEvent, ProjectRenamedEvent } from "@omg/protocol";
import { useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { inShell, macWindow, shellInvoke } from "./appearance.ts";
import { engine, engineBoot, isHistoricalEvent, onEvents, onResync, pageSettled } from "./engine.ts";
import { t } from "./i18n.ts";
import { pathName } from "./paths.ts";
import { IS_MAC, runNotifications, runSound } from "./preferences.ts";
import { alertChatKey, createRunAlertTracker, type ReadBroadcast, sameAlertPath } from "./run-alert-state.ts";
import { ensureProjects, projectLabelForRoot, projectPath } from "./shell.tsx";
import { noteCleanChatTurn } from "./star-prompt.ts";

export interface ProjectAlerts {
  /** Project roots with a chat turn currently working. */
  working: ReadonlySet<string>;
  /** Project roots with a chat waiting for the user's answer or approval. */
  waiting: ReadonlySet<string>;
  /** Project roots whose chat finished while the user was looking elsewhere. */
  unread: ReadonlySet<string>;
  /** Composite `alertChatKey(project, chat)` keys for chats with unread completions. */
  unreadChats: ReadonlySet<string>;
  /** True once the initial or post-resync `status.activeChats` snapshot has settled. */
  ready: boolean;
}

export interface ActiveChatView {
  project: string;
  /** The chat ID currently visible in the Chat panel, or `null` when the Chat panel is hidden or composing a new chat. */
  chat: string | null;
}

let alertsSnapshot: ProjectAlerts = { working: new Set(), waiting: new Set(), unread: new Set(), unreadChats: new Set(), ready: false };
const alertListeners = new Set<() => void>();
let activeChatView: ActiveChatView | undefined;
let onActiveChatViewChanged: (() => void) | undefined;

/** Reports which chat (if any) is currently visible inside the open project page so background sibling chats keep their alerts. */
export function setActiveChatView(view: ActiveChatView | undefined): void {
  if (activeChatView?.project === view?.project && activeChatView?.chat === view?.chat) return;
  activeChatView = view;
  if (view?.chat) onActiveChatViewChanged?.();
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function publishAlerts(working: Map<string, string>, waiting: Map<string, string>, unread: Map<string, { where: string; project: string }>, ready: boolean): void {
  const nextWorking = new Set(working.values());
  const nextWaiting = new Set(waiting.values());
  const nextUnread = new Set<string>();
  for (const entry of unread.values()) nextUnread.add(entry.project);
  const nextUnreadChats = new Set(unread.keys());
  if (
    alertsSnapshot.ready === ready &&
    sameSet(alertsSnapshot.working, nextWorking) &&
    sameSet(alertsSnapshot.waiting, nextWaiting) &&
    sameSet(alertsSnapshot.unread, nextUnread) &&
    sameSet(alertsSnapshot.unreadChats, nextUnreadChats)
  ) {
    return;
  }
  alertsSnapshot = { working: nextWorking, waiting: nextWaiting, unread: nextUnread, unreadChats: nextUnreadChats, ready };
  for (const listener of alertListeners) listener();
}

/** Current snapshot of project-level active chat states without subscribing a React component. */
export function projectAlerts(): ProjectAlerts {
  return alertsSnapshot;
}

/** Subscribes to project-level active chat changes from `watchRuns`. */
export function subscribeProjectAlerts(listener: () => void): () => void {
  alertListeners.add(listener);
  return () => {
    alertListeners.delete(listener);
  };
}

/** True while `root` has an active/waiting chat or before the active-chat snapshot has hydrated. */
export function isProjectBusy(alerts: Pick<ProjectAlerts, "ready" | "working" | "waiting">, root: string): boolean {
  return !alerts.ready || alerts.working.has(root) || alerts.waiting.has(root);
}

export { aggregateRunStatus, projectRunStatus, studioAttentionTone, type RunActivityStatus } from "./run-alert-state.ts";

/** Reactive per-project working, waiting, and unread states fed by the single `watchRuns` event subscription. */
export function useProjectAlerts(): ProjectAlerts {
  return useSyncExternalStore(subscribeProjectAlerts, projectAlerts);
}

export type NativeNotificationPermission = NotificationPermission | "unsupported";

/** True in the macOS desktop shell, where WKWebView cannot authorize Web Notifications and the shell bridges UNUserNotificationCenter. */
export const usesNativeNotifications = (): boolean => inShell() && (macWindow() || IS_MAC);

/** Whether this browser/WebView can show Web Notifications (not plain HTTP on LAN, and not macOS WKWebView). */
export const notificationsAvailable = (): boolean => !usesNativeNotifications() && "Notification" in window && isSecureContext;

function parseNativePermission(value: unknown): NativeNotificationPermission {
  return value === "granted" || value === "denied" || value === "default" ? value : "unsupported";
}

let nativePermissionRequest: Promise<NativeNotificationPermission> | undefined;

/** Queries the macOS desktop shell's native notification permission without prompting. */
export async function queryNativeNotificationPermission(): Promise<NativeNotificationPermission> {
  if (!usesNativeNotifications()) return "unsupported";
  try {
    return parseNativePermission(await shellInvoke("notification_permission"));
  } catch {
    return "unsupported";
  }
}

/** Prompts macOS for native notification permission when not yet decided (deduplicated across concurrent callers). */
export async function requestNativeNotificationPermission(): Promise<NativeNotificationPermission> {
  if (!usesNativeNotifications()) return "unsupported";
  nativePermissionRequest ??= shellInvoke("notification_permission", { prompt: true })
    .then(parseNativePermission)
    .catch(() => "unsupported" as const)
    .finally(() => {
      nativePermissionRequest = undefined;
    });
  return nativePermissionRequest;
}

/** Opens macOS System Settings › Notifications so the user can re-enable blocked app notifications. */
export function openNativeNotificationSettings(): Promise<unknown> {
  return shellInvoke("open_notification_settings").catch(() => {});
}

let permissionRequest: Promise<NotificationPermission> | undefined;

/** In the Windows desktop shell, silently obtains Web Notification permission for this loopback port when notifications are enabled. */
export async function ensureShellNotifications(): Promise<NotificationPermission> {
  if (!notificationsAvailable()) return "denied";
  if (inShell() && runNotifications() && Notification.permission === "default") {
    permissionRequest ??= Notification.requestPermission()
      .catch(() => Notification.permission)
      .finally(() => {
        permissionRequest = undefined;
      });
    return permissionRequest;
  }
  return Notification.permission;
}

let audio: AudioContext | undefined;

/** Two soft notes, made here: no sound file to ship. */
export function chime(): void {
  try {
    audio ??= new AudioContext();
    void audio.resume();
    const start = audio.currentTime;
    for (const [index, pitch] of [880, 1320].entries()) {
      const at = start + index * 0.12;
      const tone = audio.createOscillator();
      const volume = audio.createGain();
      tone.frequency.value = pitch;
      volume.gain.setValueAtTime(0.0001, at);
      volume.gain.exponentialRampToValueAtTime(0.12, at + 0.01);
      volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.3);
      tone.connect(volume).connect(audio.destination);
      tone.start(at);
      tone.stop(at + 0.32);
    }
  } catch {
    // No sound where audio can't start.
  }
}

/** True for the first tab to take the event; another that heard it a moment ago leaves it. */
function claim(id: number): boolean {
  const key = "omg.runAlert";
  try {
    const [taken, at] = (localStorage.getItem(key) ?? "").split(":");
    if (taken === String(id) && Date.now() - Number(at) < 10_000) return false;
    localStorage.setItem(key, `${id}:${Date.now()}`);
  } catch {
    // Storage refused: each tab alerts.
  }
  return true;
}

const READ_KEY = "omg.runAlertRead";
const READ_BROADCAST_MAX_AGE_MS = 5_000;
const HYDRATE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

const utf8 = new TextEncoder();

/** Deterministic printable ASCII tag scoped by `(project, chat)` without exposing filesystem paths to OS notification centers. */
export function notificationTag(project: string, chat: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of utf8.encode(alertChatKey(project, chat))) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

function isProjectRoute(route: string): boolean {
  return route.startsWith("/p/") && route.length > 3;
}

function broadcastRead(read: ReadBroadcast): void {
  try {
    localStorage.setItem(READ_KEY, JSON.stringify({ ...read, at: Date.now() }));
  } catch {
    // Storage refused: this window still clears its own badge.
  }
}

function readLatestBroadcast(): (ReadBroadcast & { at: number }) | undefined {
  try {
    const raw = localStorage.getItem(READ_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { where?: unknown; project?: unknown; chat?: unknown; id?: unknown; at?: unknown };
    if (typeof parsed.where !== "string" || typeof parsed.at !== "number") return undefined;
    if (Date.now() - parsed.at > READ_BROADCAST_MAX_AGE_MS) return undefined;
    return {
      where: parsed.where,
      at: parsed.at,
      ...(typeof parsed.project === "string" ? { project: parsed.project } : {}),
      ...(typeof parsed.chat === "string" ? { chat: parsed.chat } : {}),
      ...(typeof parsed.id === "number" ? { id: parsed.id } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Listens for the page's whole life. */
export function watchRuns(): () => void {
  const tracker = createRunAlertTracker((project) => projectPath({ name: pathName(project) }));
  let lastBadge = -1;
  let stopped = false;
  let ready = false;
  let readSeq = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let needsRecovery = false;
  let statusBuffer: { event: ChatStatusEvent; id: number }[] | undefined;

  const cancelRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const sync = () => {
    publishAlerts(tracker.working, tracker.waiting, tracker.unread, ready);
    if (!inShell()) return;
    const count = tracker.badgeCount();
    if (count === lastBadge) return;
    lastBadge = count;
    void shellInvoke("set_badge", { count }).catch(() => {});
  };

  const lookingAt = (assumeFocused = false): string | undefined => {
    if (document.visibilityState !== "visible") return undefined;
    if (!assumeFocused && !document.hasFocus()) return undefined;
    return location.pathname;
  };

  const viewedTargetFor = (route: string | undefined): { chat: string | null | undefined; project?: string } => {
    if (!route || !isProjectRoute(route)) return { chat: undefined };
    if (!activeChatView || !sameAlertPath(projectPath({ name: pathName(activeChatView.project) }), route)) return { chat: null };
    return { chat: activeChatView.chat, project: activeChatView.project };
  };

  const sendReadBroadcast = (where: string, chat?: string, project?: string) => {
    const watermark = tracker.lastEventId();
    broadcastRead({
      where,
      ...(project !== undefined ? { project } : {}),
      ...(chat !== undefined ? { chat } : {}),
      ...(watermark !== undefined ? { id: watermark } : {}),
    });
  };

  const clearPath = (target: string, notifyOthers: boolean, alwaysBroadcast = false, eventId?: number, chat?: string | null, projectRoot?: string) => {
    if (chat === null) return;
    const changed = tracker.clearPath(target, eventId, chat, projectRoot);
    if (changed) sync();
    if (notifyOthers && (changed || (alwaysBroadcast && isProjectRoute(target)))) {
      sendReadBroadcast(target, chat, projectRoot);
    }
  };

  const clearHere = (assumeFocused = false, alwaysBroadcast = false) => {
    const here = lookingAt(assumeFocused);
    if (here !== undefined) {
      const viewed = viewedTargetFor(here);
      clearPath(here, true, alwaysBroadcast, undefined, viewed.chat, viewed.project);
    }
  };

  // Seeds working/waiting chats from the engine on cold load and SSE resync in case earlier `chat.status` events left the ring buffer.
  const hydrateActiveChats = async (waitForSettle: boolean, attempt = 0) => {
    cancelRetry();
    needsRecovery = false;
    const seq = ++readSeq;
    if (waitForSettle) {
      await pageSettled;
      if (stopped || seq !== readSeq) return;
    }
    const buffer: { event: ChatStatusEvent; id: number }[] = [];
    statusBuffer = buffer;
    const data = (await engine.run("status", {}).catch(() => undefined))?.data as
      | { activeChats?: ChatStatusEvent[]; events?: { boot?: string; latest?: number } }
      | undefined;
    if (statusBuffer === buffer) statusBuffer = undefined;
    if (stopped || seq !== readSeq) return;
    if (!data) {
      const delay = HYDRATE_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          if (!stopped && seq === readSeq) void hydrateActiveChats(false, attempt + 1);
        }, delay);
      } else {
        needsRecovery = true;
      }
      return;
    }
    const snapshotLatest = typeof data.events?.latest === "number" ? data.events.latest : undefined;
    const newerBuffered = buffer.filter((entry) => snapshotLatest === undefined || entry.id > snapshotLatest);
    const here = lookingAt(false);
    const viewed = viewedTargetFor(here);
    tracker.hydrate(data.activeChats ?? [], newerBuffered, here, snapshotLatest, viewed.chat, viewed.project);
    ready = true;
    sync();
    if (here && isProjectRoute(here) && viewed.chat !== null) {
      sendReadBroadcast(here, viewed.chat, viewed.project);
    }
  };

  const recoverIfNeeded = () => {
    if (!needsRecovery || ready || stopped || document.visibilityState !== "visible") return;
    void hydrateActiveChats(false, 0);
  };

  const onWindowFocus = () => {
    clearHere(true, true);
    recoverIfNeeded();
  };
  const onInteraction = () => clearHere(true, false);
  const onPassiveCheck = () => {
    clearHere(false, true);
    recoverIfNeeded();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== READ_KEY || !event.newValue) return;
    try {
      const parsed = JSON.parse(event.newValue) as { where?: unknown; project?: unknown; chat?: unknown; id?: unknown };
      if (typeof parsed.where === "string") {
        clearPath(
          parsed.where,
          false,
          false,
          typeof parsed.id === "number" ? parsed.id : undefined,
          typeof parsed.chat === "string" ? parsed.chat : undefined,
          typeof parsed.project === "string" ? parsed.project : undefined,
        );
      }
    } catch {
      // Ignore malformed payloads.
    }
  };

  onActiveChatViewChanged = () => clearHere(false, true);
  addEventListener("focus", onWindowFocus);
  addEventListener("omg-window-focus", onWindowFocus);
  addEventListener("pointerdown", onInteraction, true);
  addEventListener("keydown", onInteraction, true);
  addEventListener("popstate", onPassiveCheck);
  addEventListener("storage", onStorage);
  document.addEventListener("visibilitychange", onPassiveCheck);
  void ensureShellNotifications();
  void ensureProjects().catch(() => {});
  void hydrateActiveChats(true);

  const stopResync = onResync(() => {
    cancelRetry();
    needsRecovery = false;
    tracker.onResync();
    ready = false;
    statusBuffer = undefined;
    sync();
    void hydrateActiveChats(false, 0);
  });

  const stop = onEvents((event) => {
    const historical = isHistoricalEvent(event);
    if (event.type === "project.renamed") {
      if (historical) return;
      const { from, to } = event.data as ProjectRenamedEvent;
      const here = lookingAt(false);
      const viewed = viewedTargetFor(here);
      if (tracker.onProjectRenamed(from, to, here, viewed.chat, viewed.project)) sync();
      return;
    }
    if (event.type === "chat.item") {
      if (historical) return;
      tracker.onItem(event.data as ChatItemEvent);
      return;
    }
    if (event.type !== "chat.status") return;
    const statusEvent = event.data as ChatStatusEvent;
    const { chat, project } = statusEvent;
    if (!historical) {
      statusBuffer?.push({ event: statusEvent, id: event.id });
      // Catch recent same-project reads broadcast by a focused window before our `storage` listener fired.
      const latestRead = readLatestBroadcast();
      if (
        latestRead?.id !== undefined &&
        latestRead.id >= event.id &&
        (latestRead.project !== undefined ? latestRead.project === project : sameAlertPath(latestRead.where, projectPath({ name: pathName(project) }))) &&
        (latestRead.chat === undefined || latestRead.chat === chat)
      ) {
        tracker.clearPath(latestRead.where, latestRead.id, latestRead.chat, latestRead.project);
      }
    }
    const here = lookingAt(false);
    const viewed = viewedTargetFor(here);
    const outcome = tracker.onStatus(statusEvent, {
      historical,
      eventId: event.id,
      lookingAt: here,
      viewingChat: viewed.chat,
      viewingProject: viewed.project,
    });
    if (outcome.completed) noteCleanChatTurn(event.id, engineBoot());
    if (outcome.readBroadcast) broadcastRead(outcome.readBroadcast);
    sync();
    const { kind, where } = outcome;
    if (!kind || !where) return;
    const targetRoute = `${where}?chat=${encodeURIComponent(chat)}`;
    const tag = notificationTag(project, chat);
    if (usesNativeNotifications()) {
      const wantNotify = runNotifications();
      if ((!wantNotify && !runSound()) || !claim(event.id)) return;
      if (runSound()) chime();
      if (!wantNotify) return;
      void (async () => {
        let perm = await queryNativeNotificationPermission();
        if (perm === "default") perm = await requestNativeNotificationPermission();
        if (perm === "denied") return;
        void shellInvoke("request_attention").catch(() => {});
        if (perm !== "granted") return;
        await ensureProjects().catch(() => {});
        const title = projectLabelForRoot(project);
        const body = t(`runAlerts.${kind}`);
        await shellInvoke("notify_run", { title, body, route: targetRoute, tag }).catch(() => {});
      })();
      return;
    }
    const canWebNotify = notificationsAvailable() && (Notification.permission === "granted" || (inShell() && Notification.permission === "default"));
    const notify = runNotifications() && (inShell() || canWebNotify);
    const attention = inShell() && runNotifications();
    if ((!notify && !attention && !runSound()) || !claim(event.id)) return;
    if (runSound()) chime();
    if (attention) void shellInvoke("request_attention").catch(() => {});
    if (!notify) return;
    void ensureProjects()
      .catch(() => {})
      .then(async () => {
        const title = projectLabelForRoot(project);
        const body = t(`runAlerts.${kind}`);
        if (inShell()) {
          // On desktop shells, send a native OS notification attributed to OhMyGame instead of localhost:<port>.
          const handled = (await shellInvoke("notify_run", { title, body, route: targetRoute, tag }).catch(() => false)) === true;
          if (handled) return;
        }
        if (!canWebNotify) return;
        const showWeb = () => {
          const note = new Notification(title, { body, tag });
          note.onclick = () => {
            if (inShell()) void shellInvoke("focus_window").catch(() => {});
            window.focus();
            const currentChat = new URLSearchParams(location.search).get("chat");
            if (!sameAlertPath(location.pathname, where) || currentChat !== chat || activeChatView?.chat !== chat) navigate(targetRoute);
            note.close();
          };
        };
        if (Notification.permission === "granted") showWeb();
        else void ensureShellNotifications().then((perm) => perm === "granted" && showWeb());
      })
      .catch(() => {});
  });

  return () => {
    stopped = true;
    onActiveChatViewChanged = undefined;
    cancelRetry();
    needsRecovery = false;
    stop();
    stopResync();
    removeEventListener("focus", onWindowFocus);
    removeEventListener("omg-window-focus", onWindowFocus);
    removeEventListener("pointerdown", onInteraction, true);
    removeEventListener("keydown", onInteraction, true);
    removeEventListener("popstate", onPassiveCheck);
    removeEventListener("storage", onStorage);
    document.removeEventListener("visibilitychange", onPassiveCheck);
    tracker.clearAll();
    ready = false;
    statusBuffer = undefined;
    publishAlerts(tracker.working, tracker.waiting, tracker.unread, ready);
    if (inShell() && lastBadge > 0) void shellInvoke("set_badge", { count: 0 }).catch(() => {});
  };
}
