// A run's end, as OhMyGame's (agent-notifications.ts): when a chat's agent finishes a turn or asks the person
// something while they aren't in that project (another project, another tab, the window in the back), a notification
// that opens the project, and a short sound when Settings › General asks for one. Several tabs of the page hear the
// same event; the first one to claim it alerts.
import type { ChatItemEvent, ChatStatusEvent } from "@omg/protocol";
import { navigate } from "./app.tsx";
import { inShell, shellInvoke } from "./appearance.ts";
import { onNewEvents } from "./engine.ts";
import { t } from "./i18n.ts";
import { pathName } from "./paths.ts";
import { runNotifications, runSound } from "./preferences.ts";
import { projectPath } from "./shell.tsx";

/** Whether this browser/WebView can show Web Notifications (not plain HTTP on LAN, and not macOS WKWebView). */
export const notificationsAvailable = () => "Notification" in window && isSecureContext;

let permissionRequest: Promise<NotificationPermission> | undefined;

/** In the desktop shell, silently obtains notification permission for this loopback port when notifications are enabled. */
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
  const waiting = new Set<string>();
  const unread = new Map<string, string>();
  let lastBadge = -1;

  const syncBadge = () => {
    if (!inShell()) return;
    const count = waiting.size + unread.size;
    if (count === lastBadge) return;
    lastBadge = count;
    void shellInvoke("set_badge", { count }).catch(() => {});
  };

  const clearHere = () => {
    if (document.visibilityState !== "visible" || !document.hasFocus()) return;
    let changed = false;
    for (const [chat, where] of unread) {
      if (location.pathname === where) {
        unread.delete(chat);
        changed = true;
      }
    }
    if (changed) syncBadge();
  };

  addEventListener("focus", clearHere);
  addEventListener("popstate", clearHere);
  document.addEventListener("visibilitychange", clearHere);
  void ensureShellNotifications();

  const stop = onNewEvents((event) => {
    if (event.type === "chat.item") {
      const { chat, item } = event.data as ChatItemEvent;
      // A turn that proposed a plan ends with "a plan is ready" rather than "finished".
      if (item.kind === "plan") planned.add(chat);
      if (item.kind === "note" && (item.about === "error" || item.about === "limit" || item.about === "signedOut")) failed.add(chat);
      return;
    }
    if (event.type !== "chat.status") return;
    const { chat, project, status } = event.data as ChatStatusEvent;
    const before = last.get(chat);
    last.set(chat, status);
    if (status === "waiting") waiting.add(chat);
    else waiting.delete(chat);
    const finished = status === "idle" && before === "working";
    const crashed = status === "off" && before === "working" && failed.has(chat);
    const kind = status === "waiting" ? "question" : (finished && failed.has(chat)) || crashed ? "failed" : finished && planned.has(chat) ? "plan" : finished ? "finished" : undefined;
    if (status === "idle" || status === "off") {
      planned.delete(chat);
      failed.delete(chat);
    }
    if (!kind) {
      syncBadge();
      return;
    }
    const name = pathName(project);
    const where = projectPath({ name });
    const lookingHere = document.visibilityState === "visible" && document.hasFocus() && location.pathname === where;
    if (lookingHere) {
      unread.delete(chat);
      syncBadge();
      return;
    }
    if (kind !== "question") unread.set(chat, where);
    syncBadge();
    const canWebNotify = notificationsAvailable() && (Notification.permission === "granted" || (inShell() && Notification.permission === "default"));
    const notify = runNotifications() && canWebNotify;
    const attention = inShell() && runNotifications();
    if ((!notify && !attention && !runSound()) || !claim(event.id)) return;
    if (runSound()) chime();
    if (attention) void shellInvoke("request_attention").catch(() => {});
    if (!notify) return;
    const showNote = () => {
      const body = t(`runAlerts.${kind}`);
      const note = new Notification(name, { body, tag: chat });
      note.onclick = () => {
        if (inShell()) void shellInvoke("focus_window").catch(() => {});
        window.focus();
        if (location.pathname !== where) navigate(where);
        note.close();
      };
    };
    if (Notification.permission === "granted") showNote();
    else void ensureShellNotifications().then((perm) => perm === "granted" && showNote());
  });

  return () => {
    stop();
    removeEventListener("focus", clearHere);
    removeEventListener("popstate", clearHere);
    document.removeEventListener("visibilitychange", clearHere);
    if (inShell() && lastBadge > 0) void shellInvoke("set_badge", { count: 0 }).catch(() => {});
  };
}
