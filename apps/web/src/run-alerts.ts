// A run's end, as OhMyGame's (agent-notifications.ts): when a chat's agent finishes a turn or asks the person
// something while they aren't in that project (another project, another tab, the window in the back), a notification
// that opens the project, and a short sound when Settings › General asks for one. Several tabs of the page hear the
// same event; the first one to claim it alerts.
import type { ChatItemEvent, ChatStatusEvent } from "@omg/protocol";
import { useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { inShell, macWindow, shellInvoke } from "./appearance.ts";
import { engine, isHistoricalEvent, onEvents, onResync, pageSettled } from "./engine.ts";
import { t } from "./i18n.ts";
import { pathName } from "./paths.ts";
import { IS_MAC, runNotifications, runSound } from "./preferences.ts";
import { ensureProjects, projectLabelForRoot, projectPath } from "./shell.tsx";

export interface ProjectAlerts {
  /** Project roots with a chat turn currently working. */
  working: ReadonlySet<string>;
  /** Project roots with a chat waiting for the user's answer or approval. */
  waiting: ReadonlySet<string>;
  /** Project roots whose chat finished while the user was looking elsewhere. */
  unread: ReadonlySet<string>;
}

let alertsSnapshot: ProjectAlerts = { working: new Set(), waiting: new Set(), unread: new Set() };
const alertListeners = new Set<() => void>();

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function publishAlerts(working: Map<string, string>, waiting: Map<string, string>, unread: Map<string, { where: string; project: string }>): void {
  const nextWorking = new Set(working.values());
  const nextWaiting = new Set(waiting.values());
  const nextUnread = new Set<string>();
  for (const entry of unread.values()) nextUnread.add(entry.project);
  if (sameSet(alertsSnapshot.working, nextWorking) && sameSet(alertsSnapshot.waiting, nextWaiting) && sameSet(alertsSnapshot.unread, nextUnread)) return;
  alertsSnapshot = { working: nextWorking, waiting: nextWaiting, unread: nextUnread };
  for (const listener of alertListeners) listener();
}

/** Reactive per-project working, waiting, and unread states fed by the single `watchRuns` event subscription. */
export function useProjectAlerts(): ProjectAlerts {
  return useSyncExternalStore(
    (listener) => {
      alertListeners.add(listener);
      return () => alertListeners.delete(listener);
    },
    () => alertsSnapshot,
  );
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

/** Listens for the page's whole life. */
export function watchRuns(): () => void {
  const last = new Map<string, string>();
  const planned = new Set<string>();
  const failed = new Set<string>();
  const working = new Map<string, string>();
  const waiting = new Map<string, string>();
  const unread = new Map<string, { where: string; project: string }>();
  let lastBadge = -1;
  let stopped = false;
  let readSeq = 0;
  let statusBuffer: ChatStatusEvent[] | undefined;

  const applyStatus = ({ chat, project, status }: ChatStatusEvent) => {
    if (status === "working") {
      working.set(chat, project);
      waiting.delete(chat);
    } else if (status === "waiting") {
      waiting.set(chat, project);
      working.delete(chat);
    } else {
      working.delete(chat);
      waiting.delete(chat);
    }
  };

  const sync = () => {
    publishAlerts(working, waiting, unread);
    if (!inShell()) return;
    const count = waiting.size + unread.size;
    if (count === lastBadge) return;
    lastBadge = count;
    void shellInvoke("set_badge", { count }).catch(() => {});
  };

  // Seeds working/waiting chats from the engine on cold load and SSE resync in case earlier `chat.status` events left the ring buffer.
  const hydrateActiveChats = async (waitForSettle: boolean) => {
    const seq = ++readSeq;
    if (waitForSettle) {
      await pageSettled;
      if (stopped || seq !== readSeq) return;
    }
    const buffer: ChatStatusEvent[] = [];
    statusBuffer = buffer;
    const data = (await engine.run("status", {}).catch(() => undefined))?.data as { activeChats?: ChatStatusEvent[] } | undefined;
    if (statusBuffer === buffer) statusBuffer = undefined;
    if (stopped || seq !== readSeq || !data) return;
    const active = data.activeChats ?? [];
    working.clear();
    waiting.clear();
    for (const entry of active) {
      applyStatus(entry);
      last.set(entry.chat, entry.status);
    }
    for (const entry of buffer) {
      applyStatus(entry);
      last.set(entry.chat, entry.status);
    }
    sync();
  };

  const clearHere = () => {
    if (document.visibilityState !== "visible" || !document.hasFocus()) return;
    let changed = false;
    for (const [chat, entry] of unread) {
      if (location.pathname === entry.where) {
        unread.delete(chat);
        changed = true;
      }
    }
    if (changed) sync();
  };

  addEventListener("focus", clearHere);
  addEventListener("popstate", clearHere);
  document.addEventListener("visibilitychange", clearHere);
  void ensureShellNotifications();
  void ensureProjects().catch(() => {});
  void hydrateActiveChats(true);

  const stopResync = onResync(() => {
    last.clear();
    planned.clear();
    failed.clear();
    working.clear();
    waiting.clear();
    statusBuffer = undefined;
    sync();
    void hydrateActiveChats(false);
  });

  const stop = onEvents((event) => {
    const historical = isHistoricalEvent(event);
    if (event.type === "chat.item") {
      if (historical) return;
      const { chat, item } = event.data as ChatItemEvent;
      // A turn that proposed a plan ends with "a plan is ready" rather than "finished".
      if (item.kind === "plan") planned.add(chat);
      if (item.kind === "note" && (item.about === "error" || item.about === "limit" || item.about === "signedOut")) failed.add(chat);
      return;
    }
    if (event.type !== "chat.status") return;
    const statusEvent = event.data as ChatStatusEvent;
    const { chat, project, status } = statusEvent;
    const before = last.get(chat);
    last.set(chat, status);
    if (!historical) statusBuffer?.push(statusEvent);
    applyStatus(statusEvent);
    if (historical) {
      sync();
      return;
    }
    const finished = status === "idle" && before === "working";
    const crashed = status === "off" && before === "working" && failed.has(chat);
    const kind = status === "waiting" ? "question" : (finished && failed.has(chat)) || crashed ? "failed" : finished && planned.has(chat) ? "plan" : finished ? "finished" : undefined;
    if (status === "idle" || status === "off") {
      planned.delete(chat);
      failed.delete(chat);
    }
    if (!kind) {
      sync();
      return;
    }
    const name = pathName(project);
    const where = projectPath({ name });
    const lookingHere = document.visibilityState === "visible" && document.hasFocus() && location.pathname === where;
    if (lookingHere) {
      unread.delete(chat);
      sync();
      return;
    }
    if (kind !== "question") unread.set(chat, { where, project });
    sync();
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
        await shellInvoke("notify_run", { title, body, route: where, tag: chat }).catch(() => {});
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
          const handled = (await shellInvoke("notify_run", { title, body, route: where, tag: chat }).catch(() => false)) === true;
          if (handled) return;
        }
        if (!canWebNotify) return;
        const showWeb = () => {
          const note = new Notification(title, { body, tag: chat });
          note.onclick = () => {
            if (inShell()) void shellInvoke("focus_window").catch(() => {});
            window.focus();
            if (location.pathname !== where) navigate(where);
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
    stop();
    stopResync();
    removeEventListener("focus", clearHere);
    removeEventListener("popstate", clearHere);
    document.removeEventListener("visibilitychange", clearHere);
    working.clear();
    waiting.clear();
    unread.clear();
    statusBuffer = undefined;
    publishAlerts(working, waiting, unread);
    if (inShell() && lastBadge > 0) void shellInvoke("set_badge", { count: 0 }).catch(() => {});
  };
}
