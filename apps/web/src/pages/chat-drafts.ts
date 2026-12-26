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
let hydrated = false;

function storage(): DraftStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  const store = storage();
  if (!store) return;
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") continue;
      const value = entry[1] as Record<string, unknown>;
      const text = typeof value.text === "string" && value.text ? value.text.slice(0, MAX_TEXT_CHARS) : undefined;
      const planning = value.planning === true ? true : undefined;
      if (text || planning) memory.set(entry[0], { ...(text ? { text } : {}), ...(planning ? { planning } : {}) });
    }
    trim();
  } catch {
    // Ignore malformed storage entries and keep in-memory state.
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
    if (!memory.size) store.removeItem(STORAGE_KEY);
    else store.setItem(STORAGE_KEY, JSON.stringify([...memory.entries()]));
  } catch {
    // Storage quota exceeded or unavailable; in-memory drafts still work.
  }
}

export function chatDraftKey(root: string, chatId: string | undefined, panel?: string): string {
  return panel ? `${root}\0${panel}:${chatId ?? "new"}` : `${root}:${chatId ?? "new"}`;
}

export function readChatDraft(key: string): ChatDraft {
  hydrate();
  const found = memory.get(key);
  if (!found) return EMPTY;
  return { text: found.text ?? "", planning: Boolean(found.planning) };
}

export function writeChatDraft(key: string, patch: { text?: string; planning?: boolean }): void {
  hydrate();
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
  hydrate();
  const prev = memory.get(key);
  const currentText = prev?.text ?? "";
  if (expectedText !== undefined && currentText !== expectedText.slice(0, MAX_TEXT_CHARS)) return false;
  if (!currentText) return true;
  writeChatDraft(key, { text: "" });
  return true;
}

export function deleteChatDraft(key: string): void {
  hydrate();
  if (!memory.delete(key)) return;
  persist();
}

/** Resets cached in-memory state (tests only). */
export function resetChatDraftsForTest(): void {
  memory.clear();
  hydrated = false;
}
