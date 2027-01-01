// Per-chat composer drafts (`text` + `planning`) persisted in bounded localStorage so switching chats or
// reloading the page never loses an unsent message or Plan-mode toggle (#119).

const STORAGE_KEY = "ohmygame:chat-drafts";
const MAX_DRAFTS = 50;
const MAX_TEXT_CHARS = 100_000;

export interface ChatDraft {
  text: string;
  planning: boolean;
}

interface StoredDraft {
  text?: string;
  planning?: boolean;
}

interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const EMPTY: ChatDraft = { text: "", planning: false };
const memory = new Map<string, StoredDraft>();
let lastRaw: string | null | undefined;
let listeningStorage = false;

function storage(): DraftStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function parseStoredDrafts(raw: string | null): Map<string, StoredDraft> {
  const next = new Map<string, StoredDraft>();
  if (!raw) return next;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return next;
    for (const entry of parsed) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") continue;
      const value = entry[1] as Record<string, unknown>;
      const text = typeof value.text === "string" && value.text ? value.text.slice(0, MAX_TEXT_CHARS) : undefined;
      const planning = value.planning === true ? true : undefined;
      if (text || planning) next.set(entry[0], { ...(text ? { text } : {}), ...(planning ? { planning } : {}) });
    }
  } catch {
    // Ignore malformed storage entries.
  }
  return next;
}

function ensureStorageListener(): void {
  const host = globalThis as { addEventListener?: (type: string, listener: (event: { key?: string | null }) => void) => void };
  if (listeningStorage || typeof host.addEventListener !== "function") return;
  listeningStorage = true;
  host.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return;
    lastRaw = undefined;
  });
}

function syncFromStorage(): void {
  ensureStorageListener();
  const store = storage();
  if (!store) return;
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (raw === lastRaw) return;
    lastRaw = raw;
    memory.clear();
    for (const [key, draft] of parseStoredDrafts(raw)) memory.set(key, draft);
    trim();
  } catch {
    // Keep in-memory state when storage cannot be read.
  }
}

function trim(): void {
  while (memory.size > MAX_DRAFTS) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

function persist(): void {
  const store = storage();
  if (!store) return;
  try {
    if (!memory.size) {
      store.removeItem(STORAGE_KEY);
      lastRaw = null;
    } else {
      const serialized = JSON.stringify([...memory.entries()]);
      store.setItem(STORAGE_KEY, serialized);
      lastRaw = serialized;
    }
  } catch {
    // Storage quota exceeded or unavailable; in-memory drafts still work.
  }
}

export function chatDraftKey(root: string, chatId: string | undefined, panel?: string): string {
  return panel ? `${root}\0${panel}:${chatId ?? "new"}` : `${root}:${chatId ?? "new"}`;
}

export function readChatDraft(key: string): ChatDraft {
  syncFromStorage();
  const found = memory.get(key);
  if (!found) return EMPTY;
  return { text: found.text ?? "", planning: Boolean(found.planning) };
}

export function writeChatDraft(key: string, patch: { text?: string; planning?: boolean }): void {
  syncFromStorage();
  const prev = memory.get(key);
  const nextText = patch.text !== undefined ? patch.text.slice(0, MAX_TEXT_CHARS) : (prev?.text ?? "");
  const nextPlanning = patch.planning !== undefined ? patch.planning : Boolean(prev?.planning);
  const prevText = prev?.text ?? "";
  const prevPlanning = Boolean(prev?.planning);
  if (nextText === prevText && nextPlanning === prevPlanning && (Boolean(prev) === Boolean(nextText || nextPlanning))) return;
  memory.delete(key);
  if (nextText || nextPlanning) {
    memory.set(key, { ...(nextText ? { text: nextText } : {}), ...(nextPlanning ? { planning: true } : {}) });
    trim();
  }
  persist();
}

/**
 * Clears the stored draft text for `key` (preserving `planning`) only when it still matches `expectedText`
 * (or unconditionally when `expectedText` is omitted), preventing async upload/send races from wiping newer typing.
 */
export function clearChatDraftText(key: string, expectedText?: string): boolean {
  syncFromStorage();
  const prev = memory.get(key);
  const currentText = prev?.text ?? "";
  if (expectedText !== undefined && currentText !== expectedText.slice(0, MAX_TEXT_CHARS)) return false;
  if (!currentText) return true;
  writeChatDraft(key, { text: "" });
  return true;
}

export function deleteChatDraft(key: string): void {
  syncFromStorage();
  if (!memory.delete(key)) return;
  persist();
}

/** Resets cached in-memory state (tests only). */
export function resetChatDraftsForTest(): void {
  memory.clear();
  lastRaw = undefined;
}
