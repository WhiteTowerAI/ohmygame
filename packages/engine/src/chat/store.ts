// A chat's record in the project: `.ohmygame/chats/<id>.jsonl`, one JSON object a line, only ever appended.
// `{"meta": {...}}` lines set the chat's facts (later ones win, key by key); `{"item": {...}}` lines add an item
// or replace the one with the same id; `{"turn": {...}}` lines note where the agent's own session was at a turn
// (later ones for the same user item win). It is what people read back, not the agent's context: the agent keeps
// that itself, and `meta.session` says which of its sessions to resume.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { ChatItem, ChatPermissionMode } from "@omg/protocol";

export const CHATS_FOLDER = path.join(".ohmygame", "chats");
const VERSION = 1;

export interface ChatMeta {
  version: number;
  id: string;
  agent: string;
  title: string;
  createdAt: string;
  /** The agent's own session id; null once the chat went back to before its first turn. */
  session?: string | null;
  /** The agent's model, by its id; its default when absent or null. */
  model?: string | null;
  /** How hard the model thinks, one of its `efforts`; null or absent: the agent's own. */
  effort?: string | null;
  /** Speed tier for the model (one of its `speeds`, or `"standard"`); null or absent: the agent's own. */
  speed?: string | null;
  /** The next start makes a new session from another (`StartOptions.fork`); null once it has. */
  fork?: { session: string; through?: string; before?: string } | null;
  /** Told to the agent with the next message: the conversation so far, for a session that starts without it. */
  handoff?: string | null;
  /** Auto: the agent's questions and OhMyGame's spending are answered yes without asking (not publishing); null once off. */
  auto?: boolean | null;
  /** Permission mode (`chat_mode`): ask, accept-edits, auto, or bypass; null falls back to default. */
  permission?: ChatPermissionMode | null;
  /** What the person answered "always" for in this chat, by the key its question had (`Chats.ask`). */
  allowed?: string[];
  /** A plugin page's own chat (`<plugin>/<page>`): only that page lists it (`chat_list --panel`), and it names no project. */
  panel?: string;
  /** When the person archived it; null once brought back. */
  archived?: string | null;
  /**
   * The other agents this chat had, by name, each as it was when the chat moved on from it: its session, the last
   * item it saw, and its model and effort. Gone when it is the chat's agent again; null once the chat went back.
   */
  others?: Record<string, AgentStay> | null;
}

/** An agent the chat moved on from (`ChatMeta.others`). */
export interface AgentStay {
  session: string;
  seen: string;
  model?: string;
  effort?: string;
  speed?: string;
}

/**
 * A turn the person's message `item` started: the agent's session it ran in, and the agent's mark for it
 * (`DriverSink.mark`) once it said one, so the chat can go back to it.
 */
export interface TurnPoint {
  item: string;
  session?: string;
  mark?: string;
}

export interface StoredChat {
  meta: ChatMeta;
  items: ChatItem[];
  /** By the user item that started each turn. */
  turns: Map<string, TurnPoint>;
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

export function appendTurn(project: string, id: string, turn: TurnPoint): void {
  appendFileSync(file(project, id), `${JSON.stringify({ turn })}\n`);
}

/** Reads a chat back. A line that isn't JSON (a write cut short) is skipped; a newer format is refused. */
export function readChat(project: string, id: string): StoredChat | undefined {
  let text: string;
  try {
    text = readFileSync(file(project, id), "utf8");
  } catch {
    return undefined;
  }
  // A crash mid-write can leave an unterminated trailing line; close it so the next append starts cleanly.
  if (text.length > 0 && !text.endsWith("\n")) {
    try {
      appendFileSync(file(project, id), "\n");
    } catch {}
  }
  let meta: Partial<ChatMeta> = {};
  const items = new Map<string, ChatItem>();
  const turns = new Map<string, TurnPoint>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let value: { meta?: Partial<ChatMeta>; item?: ChatItem; turn?: TurnPoint };
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (value.meta) meta = { ...meta, ...value.meta };
    if (value.item?.id) items.set(value.item.id, value.item);
    if (typeof value.turn?.item === "string") turns.set(value.turn.item, value.turn);
  }
  if (meta.id !== id || !meta.agent || (meta.version ?? 0) > VERSION) return undefined;
  const list = [...items.values()];
  return { meta: meta as ChatMeta, items: list, turns, updatedAt: list.at(-1)?.at ?? meta.createdAt ?? "" };
}

/** Removes a chat's record and its attached files folder when no surviving branch still references it. */
export function deleteChat(project: string, id: string): void {
  if (!/^[a-z0-9]+$/.test(id)) return;
  rmSync(file(project, id), { force: true });
  const folder = path.join(project, CHATS_FOLDER);
  const posixFolder = CHATS_FOLDER.split(path.sep).join("/");
  const needlePosix = `${posixFolder}/${id}/`;
  const needleWin = `${posixFolder.replaceAll("/", "\\\\")}\\\\${id}\\\\`;
  let referenced = false;
  try {
    for (const name of readdirSync(folder)) {
      if (!name.endsWith(".jsonl")) continue;
      const text = readFileSync(path.join(folder, name), "utf8");
      if (text.includes(needlePosix) || text.includes(needleWin)) {
        referenced = true;
        break;
      }
    }
  } catch {
    // If the chats folder can't be scanned, keep the attachment folder safe.
    referenced = true;
  }
  if (!referenced) rmSync(path.join(folder, id), { recursive: true, force: true });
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

/** How much of the conversation a new session is told when it can't carry on in the agent's own. */
const HANDOFF_CHARS = 30_000;

/**
 * What a session that starts without the conversation is told of it, after the person's message: `why` it starts
 * without it, what was said, then `files` (how the project's files stand).
 */
export function handoffOf(items: ChatItem[], why: string, files: string, who: (item: ChatItem) => string = () => "You", what = "What was said before this message"): string {
  let said = items
    .flatMap((item) => (item.kind === "user" ? [`Person: ${item.text}`] : item.kind === "agent" && item.text.trim() ? [`${who(item)}: ${item.text}`] : []))
    .join("\n\n");
  if (said.length > HANDOFF_CHARS) said = `…${said.slice(-HANDOFF_CHARS)}`;
  return `\n\n(${why}. ${what}, oldest first:\n\n${said}\n\n${files})`;
}
