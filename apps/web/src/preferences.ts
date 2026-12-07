// Settings › General's choices that belong to this browser, as OhMyGame's (general-preferences.ts): where the app opens,
// which key sends a message, and whether a run's end notifies and sounds. A phone and a computer may want them
// differently, so each keeps its own.

export type OpenTo = "home" | "last";
export type SendKey = "enter" | "mod-enter";

const OPEN_TO = "omg.openTo";
const SEND_KEY = "omg.sendKey";
const LAST_PROJECT = "omg.lastProject";
const RUN_NOTIFICATIONS = "omg.runNotifications";
const RUN_SOUND = "omg.runSound";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | undefined): void {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // A private window may refuse storage; the choice holds until the page reloads.
  }
}

export const openTo = (): OpenTo => (read(OPEN_TO) === "last" ? "last" : "home");
export const setOpenTo = (value: OpenTo) => write(OPEN_TO, value === "home" ? undefined : value);
export const sendKey = (): SendKey => (read(SEND_KEY) === "mod-enter" ? "mod-enter" : "enter");
export const setSendKey = (value: SendKey) => write(SEND_KEY, value === "enter" ? undefined : value);

/** On unless turned off, as OhMyGame's; the browser still has to allow it. */
export const runNotifications = () => read(RUN_NOTIFICATIONS) !== "off";
export const setRunNotifications = (on: boolean) => write(RUN_NOTIFICATIONS, on ? undefined : "off");
/** Off unless turned on, as OhMyGame's. */
export const runSound = () => read(RUN_SOUND) === "on";
export const setRunSound = (on: boolean) => write(RUN_SOUND, on ? "on" : undefined);

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

/** Whether a key press in a message box sends it: Enter (Shift+Enter breaks the line), or ⌘/Ctrl+Enter (Enter breaks it). */
export function sendsMessage(event: { key: string; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean; nativeEvent: { isComposing: boolean } }): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return false;
  return sendKey() === "enter" || (IS_MAC ? event.metaKey : event.ctrlKey);
}

/** The project opened last in this browser, by its name in the address. */
export const rememberProject = (name: string) => write(LAST_PROJECT, name);
export function forgetProject(name: string): void {
  if (read(LAST_PROJECT) === name) write(LAST_PROJECT, undefined);
}

/** Where the app starts when opened at /: the last project, when asked for and there was one. */
export function startPath(): string | undefined {
  const last = read(LAST_PROJECT);
  return openTo() === "last" && last ? `/p/${encodeURIComponent(last)}` : undefined;
}
