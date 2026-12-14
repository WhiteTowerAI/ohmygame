// Settings › General's choices, as OhMyGame's (general-preferences.ts): where the app opens,
// which key sends a message, and whether a run's end notifies and sounds. This computer's pages share them; a phone
// may want them differently and keeps its own (choices.ts).
import type { ChatPermissionMode } from "@omg/protocol";
import { keepChoice, readChoice } from "./choices.ts";
import { isComposing, type KeyEventLike } from "./keys.ts";

export type OpenTo = "home" | "last";
export type SendKey = "enter" | "mod-enter";

const OPEN_TO = "omg.openTo";
const SEND_KEY = "omg.sendKey";
const LAST_PROJECT = "omg.lastProject";
const RUN_NOTIFICATIONS = "omg.runNotifications";
const RUN_SOUND = "omg.runSound";
const CHAT_PERMISSION = "ohmygame:chat-permission";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const write = (key: string, value: string | undefined) => keepChoice(key, value ?? null);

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
export function sendsMessage(event: KeyEventLike & { key: string; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean }): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || isComposing(event)) return false;
  return sendKey() === "enter" || (IS_MAC ? event.metaKey : event.ctrlKey);
}

/** The project opened last in this browser, by its name in the address. */
export const rememberProject = (name: string) => write(LAST_PROJECT, name);
export function forgetProject(name: string): void {
  if (read(LAST_PROJECT) === name) write(LAST_PROJECT, undefined);
}

/** Remembered chat permission mode override from the composer, or undefined to follow Settings › Agents. */
export function readPermissionChoice(): ChatPermissionMode | undefined {
  const saved = readChoice(CHAT_PERMISSION);
  return saved === "ask" || saved === "accept-edits" || saved === "auto" || saved === "bypass" ? saved : undefined;
}
export const keepPermissionChoice = (mode: ChatPermissionMode | null) => keepChoice(CHAT_PERMISSION, mode);

/** Where the app starts when opened at /: the last project, when asked for and there was one. */
export function startPath(): string | undefined {
  const last = read(LAST_PROJECT);
  return openTo() === "last" && last ? `/p/${encodeURIComponent(last)}` : undefined;
}
