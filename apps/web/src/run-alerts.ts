// A run's end, as OhMyGame's (agent-notifications.ts): when a chat's agent finishes a turn or asks the person
// something while they aren't in that project (another project, another tab, the window in the back), a notification
// that opens the project, and a short sound when Settings › General asks for one. Several tabs of the page hear the
// same event; the first one to claim it alerts.
import type { ChatItemEvent, ChatStatusEvent } from "@omg/protocol";
import { navigate } from "./app.tsx";
import { onNewEvents } from "./engine.ts";
import { t } from "./i18n.ts";
import { pathName } from "./paths.ts";
import { runNotifications, runSound } from "./preferences.ts";
import { projectPath } from "./shell.tsx";

/** Whether this browser can show notifications from the page (not over plain http on the network, as a phone pairs). */
export const notificationsAvailable = () => "Notification" in window && isSecureContext;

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
  return onNewEvents((event) => {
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
    const finished = status === "idle" && before === "working";
    const crashed = status === "off" && before === "working" && failed.has(chat);
    const kind = status === "waiting" ? "question" : (finished && failed.has(chat)) || crashed ? "failed" : finished && planned.has(chat) ? "plan" : finished ? "finished" : undefined;
    if (status === "idle" || status === "off") {
      planned.delete(chat);
      failed.delete(chat);
    }
    if (!kind) return;
    const name = pathName(project);
    const where = projectPath({ name });
    if (document.visibilityState === "visible" && document.hasFocus() && location.pathname === where) return;
    const notify = runNotifications() && notificationsAvailable() && Notification.permission === "granted";
    if ((!notify && !runSound()) || !claim(event.id)) return;
    if (runSound()) chime();
    if (!notify) return;
    const note = new Notification(name, { body: t(`runAlerts.${kind}`), tag: chat });
    note.onclick = () => {
      window.focus();
      if (location.pathname !== where) navigate(where);
      note.close();
    };
  });
}
