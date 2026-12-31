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

const write = (key: string, value: string | undefined) => keepChoice(key, value ?? null);

export const openTo = (): OpenTo => (readChoice(OPEN_TO) === "last" ? "last" : "home");
export const setOpenTo = (value: OpenTo) => write(OPEN_TO, value === "home" ? undefined : value);
export const sendKey = (): SendKey => (readChoice(SEND_KEY) === "mod-enter" ? "mod-enter" : "enter");
export const setSendKey = (value: SendKey) => write(SEND_KEY, value === "enter" ? undefined : value);

/** On unless turned off, as OhMyGame's; the browser still has to allow it. */
export const runNotifications = () => readChoice(RUN_NOTIFICATIONS) !== "off";
export const setRunNotifications = (on: boolean) => write(RUN_NOTIFICATIONS, on ? undefined : "off");
/** Off unless turned on, as OhMyGame's. */
export const runSound = () => readChoice(RUN_SOUND) === "on";
export const setRunSound = (on: boolean) => write(RUN_SOUND, on ? "on" : undefined);

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");

type ComposerKeyEvent = KeyEventLike & { key: string; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean };

/** Whether a key press in a message box sends it: Enter (Shift+Enter breaks the line), or ⌘/Ctrl+Enter (Enter breaks it). */
export function sendsMessage(event: ComposerKeyEvent): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || isComposing(event)) return false;
  return sendKey() === "enter" || (IS_MAC ? event.metaKey : event.ctrlKey);
}

/** Whether a key press in a message box sends immediately (steer or stop & send): ⌥+Enter on macOS, Alt+Enter elsewhere. */
export function sendsNow(event: ComposerKeyEvent): boolean {
  return event.key === "Enter" && event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey && !isComposing(event);
}

/** Platform-appropriate shortcut label for immediate send (⌥↵ on macOS, Alt+↵ elsewhere). */
export const sendNowShortcut = (): string => (IS_MAC ? "⌥↵" : "Alt+↵");

/** The project opened last in this browser, by its name in the address. */
export const rememberProject = (name: string) => write(LAST_PROJECT, name);
export function forgetProject(name: string): void {
  if (readChoice(LAST_PROJECT) === name) write(LAST_PROJECT, undefined);
}

/** Remembered chat permission mode override from the composer, or undefined to follow Settings › Agents. */
export function readPermissionChoice(): ChatPermissionMode | undefined {
  const saved = readChoice(CHAT_PERMISSION);
  return saved === "ask" || saved === "accept-edits" || saved === "auto" || saved === "bypass" ? saved : undefined;
}
export const keepPermissionChoice = (mode: ChatPermissionMode | null) => keepChoice(CHAT_PERMISSION, mode);

/** Where the app starts when opened at /: the last project, when asked for and there was one. */
export function startPath(): string | undefined {
  const last = readChoice(LAST_PROJECT);
  return openTo() === "last" && last ? `/p/${encodeURIComponent(last)}` : undefined;
}

const RECENT_WORKSPACES_KEY = "ohmygame:recent-workspaces";
const MAX_RECENT_WORKSPACES = 20;

function readRecentWorkspacesRaw(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_WORKSPACES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeRecentWorkspacesRaw(roots: readonly string[]): void {
  try {
    if (!roots.length) localStorage.removeItem(RECENT_WORKSPACES_KEY);
    else localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(roots.slice(0, MAX_RECENT_WORKSPACES)));
  } catch {
    // Ignore storage unavailability.
  }
}

/** Records a visited workspace (game, Skill Studio, or Plugin Studio) for cross-kind ⌘K recents without mutating `omg.lastProject`. */
export function rememberWorkspace(root: string): void {
  if (!root) return;
  const current = readRecentWorkspacesRaw();
  if (current[0] === root) return;
  writeRecentWorkspacesRaw([root, ...current.filter((item) => item !== root)]);
}

/** Recently visited workspace roots across all kinds, newest first. */
export function recentWorkspaceRoots(): string[] {
  return readRecentWorkspacesRaw();
}

/** Removes a forgotten workspace root from cross-kind recents. */
export function forgetWorkspaceRecent(root: string): void {
  if (!root) return;
  const current = readRecentWorkspacesRaw();
  if (!current.includes(root)) return;
  writeRecentWorkspacesRaw(current.filter((item) => item !== root));
}

/** Keeps cross-kind recent workspace roots aligned when a project folder is renamed. */
export function renameWorkspaceRecent(from: string, to: string): void {
  if (!from || !to || from === to) return;
  const current = readRecentWorkspacesRaw();
  if (!current.includes(from)) return;
  writeRecentWorkspacesRaw(current.map((item) => (item === from ? to : item)));
}
