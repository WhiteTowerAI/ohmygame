// A chat's record in the project: `.ohmygame/chats/<id>.jsonl`, one JSON object a line, only ever appended.
// `{"meta": {...}}` lines set the chat's facts (later ones win, key by key); `{"item": {...}}` lines add an item
// or replace the one with the same id. It is what people read back, not the agent's context: the agent keeps
// that itself, and `meta.session` says which of its sessions to resume.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ChatItem } from "@omg/protocol";

export const CHATS_FOLDER = path.join(".ohmygame", "chats");
const VERSION = 1;

export interface ChatMeta {
  version: number;
  id: string;
  agent: string;
  title: string;
  createdAt: string;
  /** The agent's own session id. */
  session?: string;
  /** The agent's model, by its id; its default when absent. */
  model?: string;
}

export interface StoredChat {
  meta: ChatMeta;
  items: ChatItem[];
  updatedAt: string;
}

const file = (project: string, id: string) => path.join(project, CHATS_FOLDER, `${id}.jsonl`);

export function chatExists(project: string, id: string): boolean {
  return /^[a-z0-9]+$/.test(id) && existsSync(file(project, id));
}

export function createChat(project: string, meta: Omit<ChatMeta, "version">): ChatMeta {
  mkdirSync(path.join(project, CHATS_FOLDER), { recursive: true });
  const full = { version: VERSION, ...meta };
  appendFileSync(file(project, meta.id), `${JSON.stringify({ meta: full })}\n`, { flag: "wx" });
  return full;
}

export function appendMeta(project: string, id: string, meta: Partial<ChatMeta>): void {
  appendFileSync(file(project, id), `${JSON.stringify({ meta })}\n`);
}

export function appendItem(project: string, id: string, item: ChatItem): void {
  appendFileSync(file(project, id), `${JSON.stringify({ item })}\n`);
}

/** Reads a chat back. A line that isn't JSON (a write cut short) is skipped; a newer format is refused. */
export function readChat(project: string, id: string): StoredChat | undefined {
  let text: string;
  try {
    text = readFileSync(file(project, id), "utf8");
  } catch {
    return undefined;
  }
  let meta: Partial<ChatMeta> = {};
  const items = new Map<string, ChatItem>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let value: { meta?: Partial<ChatMeta>; item?: ChatItem };
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (value.meta) meta = { ...meta, ...value.meta };
    if (value.item?.id) items.set(value.item.id, value.item);
  }
  if (!meta.id || !meta.agent || (meta.version ?? 0) > VERSION) return undefined;
  const list = [...items.values()];
  return { meta: meta as ChatMeta, items: list, updatedAt: list.at(-1)?.at ?? meta.createdAt ?? "" };
}

/** Every chat in the project, newest activity first. */
export function listChats(project: string): StoredChat[] {
  let names: string[];
  try {
    names = readdirSync(path.join(project, CHATS_FOLDER));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => readChat(project, name.slice(0, -".jsonl".length)))
    .filter((chat): chat is StoredChat => chat !== undefined)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
