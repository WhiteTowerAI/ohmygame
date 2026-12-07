// `omg import`'s chats: the OhMyGame app's conversations, as chats in the project's `.ohmygame/chats/`. The app's
// files are only read.
// compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-03-07. Two series and 90 days after the first release; the date moves to 90 days after it really ships, with import-app.ts.
// Reads the app's conversation layout as of beta.9: Pi session files (format versions 1–3) in
// data/projects/<id>/session/ and its archived/ folder, with the app's `ohmygame-*` custom entries. This file and
// import-app.ts are the only places Next reads it (plan §7).
//
// Only the branch the app showed is brought over: from the file's last entry back along `parentId`. A file is read
// twice, line by line, so a session holding pictures is never in memory whole: first for the tree, then for the
// entries on the branch.
import { createReadStream } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Lines } from "../core/process.ts";
import type { ChatItem, ChatQuestion, ChatStep, ChatUsage } from "@omg/protocol";
import { appendItem, CHATS_FOLDER, createChat, handoffOf } from "../chat/store.ts";

/** One of the app's conversations, as found. */
export interface OldChat {
  file: string;
  /** Pi's session id: what imported.json remembers it by. */
  session: string;
  archived: boolean;
}

const TITLE_LENGTH = 80;
const DETAIL_LENGTH = 300;
const PICTURE_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
/** The app's agents, by its runtime ids; anything else (OpenCode, a plugin's agent) continues with Pi, which Next always has. */
const AGENTS: Record<string, string> = { "claude-code-cli": "claude", "codex-cli": "codex" };
const NATIVE_API = "ohmygame-native";

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

async function* lines(file: string): AsyncGenerator<Json> {
  const found: Json[] = [];
  const reader = new Lines((line) => {
    try {
      const value = record(JSON.parse(line));
      if (value) found.push(value);
    } catch {
      // A line cut short: the app skips it too.
    }
  });
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    reader.push(chunk as string);
    yield* found.splice(0);
  }
  reader.end();
  yield* found.splice(0);
}

/** The project's conversations not yet brought over (`done`: their session ids). */
export async function findChats(storage: string, done: ReadonlySet<string>): Promise<OldChat[]> {
  const found: OldChat[] = [];
  for (const [folder, archived] of [[path.join(storage, "session"), false], [path.join(storage, "session", "archived"), true]] as const) {
    const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl")).sort();
    for (const name of names) {
      const file = path.join(folder, name);
      let session: string | undefined;
      let said = false;
      for await (const entry of lines(file)) {
        if (entry.type === "session") session = text(entry.id);
        else if (entry.type === "message" && record(entry.message)?.role === "user") {
          said = true;
          break;
        }
      }
      // A conversation nobody wrote in has nothing to bring.
      if (session && said && !done.has(session)) found.push({ file, session, archived });
    }
  }
  return found;
}

/** The ids of the entries on the branch the app showed, or every entry for a file from before ids (version 1). */
async function branchOf(file: string): Promise<Set<string> | undefined> {
  const parents = new Map<string, string | undefined>();
  let last: string | undefined;
  let version = 1;
  for await (const entry of lines(file)) {
    if (entry.type === "session") {
      version = typeof entry.version === "number" ? entry.version : 1;
      continue;
    }
    const id = text(entry.id);
    if (!id) continue;
    parents.set(id, text(entry.parentId) ?? undefined);
    last = id;
  }
  if (version < 2) return undefined;
  const branch = new Set<string>();
  for (let id = last; id && !branch.has(id); id = parents.get(id)) branch.add(id);
  return branch;
}

/** What the person typed, from what the app sent the agent: its editor context, attachments and file list taken off. */
function typed(wire: string): string {
  let rest = wire;
  const editor = rest.lastIndexOf("\n\n<editor-context>\n");
  if (editor >= 0 && rest.endsWith("\n</editor-context>")) rest = rest.slice(0, editor);
  const attachments = rest.lastIndexOf("\n\n<local-attachments>\n");
  if (attachments >= 0) {
    const closing = rest.indexOf("\n</local-attachments>", attachments);
    if (closing >= 0) rest = rest.slice(0, attachments) + rest.slice(closing + "\n</local-attachments>".length);
  }
  const references = rest.lastIndexOf("\n\n<workspace-file-references>\n");
  if (references >= 0) rest = rest.slice(0, references);
  return rest.trim();
}

const clip = (value: string, length: number) => (value.length > length ? `${value.slice(0, length - 1)}…` : value);

/** A tool call as a step: what it ran or touched, as Next's own steps say it. */
function toolItem(id: string, at: string, name: string, args: Json): Extract<ChatItem, { kind: "tool" }> & { id: string; at: string } {
  const lower = name.toLowerCase();
  const command = text(args.command) ?? text(args.cmd);
  const file = text(args.path) ?? text(args.file_path) ?? text(args.filePath);
  const step: ChatStep | undefined =
    command && (lower === "bash" || lower === "shell" || lower.includes("command"))
      ? { action: "command", target: command }
      : file && ["read", "write", "edit", "multiedit"].includes(lower)
        ? { action: lower === "multiedit" ? "edit" : (lower as "read" | "write" | "edit"), target: file }
        : { action: "other", name };
  const detail = step.target ?? (Object.keys(args).length ? clip(JSON.stringify(args), DETAIL_LENGTH) : undefined);
  return { id, at, kind: "tool", title: name, ...(detail ? { detail } : {}), status: "done", step };
}

function questionsOf(item: Json): Extract<ChatItem, { kind: "questions" }> | undefined {
  const asked = Array.isArray(item.questions) ? item.questions.map(record).filter((each): each is Json => !!each) : [];
  if (!asked.length) return undefined;
  const questions: ChatQuestion[] = asked.map((question, index) => ({
    id: text(question.id) ?? String(index),
    question: text(question.prompt) ?? "",
    options: (Array.isArray(question.options) ? question.options.map(record).filter((each): each is Json => !!each) : []).map((option) => ({
      label: text(option.label) ?? text(option.value) ?? "",
      ...(text(option.description) ? { description: text(option.description) } : {}),
    })),
    ...(question.multiSelect === true ? { multiple: true } : {}),
    other: question.allowOther === true,
  }));
  if (item.status !== "completed") return { kind: "questions", questions, skipped: true } as Extract<ChatItem, { kind: "questions" }>;
  const answers: Record<string, string[]> = {};
  for (const answer of (Array.isArray(item.answers) ? item.answers : []).map(record)) {
    const id = text(answer?.questionId);
    if (!id || !answer) continue;
    const values = Array.isArray(answer.values) && answer.values.every((value) => typeof value === "string") ? (answer.values as string[]) : undefined;
    const label = text(answer.label) ?? text(answer.value);
    (answers[id] ??= []).push(...(values ?? (label ? [label] : [])));
  }
  return { kind: "questions", questions, answers } as Extract<ChatItem, { kind: "questions" }>;
}

function approvalOf(item: Json): Extract<ChatItem, { kind: "confirm" }> | undefined {
  const request = record(item.request);
  if (!request) return undefined;
  const title = text(request.title) ?? text(request.tool) ?? "A step";
  const detail = text(request.command) ?? text(request.path) ?? text(request.reason) ?? text(request.input);
  const decision = text(item.decision);
  const answer = decision === "allow" ? "yes" : decision === "allow-always" || decision === "allow-session" ? "always" : "no";
  return { kind: "confirm", title, ...(detail ? { detail: clip(detail, DETAIL_LENGTH) } : {}), always: false, answer } as Extract<ChatItem, { kind: "confirm" }>;
}

/**
 * Brings one conversation over into `project` as a new chat; returns its id. The chat has no session of the agent's:
 * its first message tells a new one what was said (`handoff`), as M30's chats that went back do.
 */
export async function importChat(chat: OldChat, project: string): Promise<string> {
  const branch = await branchOf(chat.file);
  const id = randomBytes(4).toString("hex");
  const folder = path.join(project, CHATS_FOLDER, id, "files");
  const items: ChatItem[] = [];
  let createdAt = "";
  let title = "";
  let firstWords = "";
  let runtime: string | undefined;
  let lastAt = "";
  let typedNext: string | undefined;
  let pictures = 0;
  let usage: ChatUsage | undefined;
  const tools = new Map<string, Extract<ChatItem, { kind: "tool" }> & { id: string; at: string }>();
  const add = (item: ChatItem) => items.push(item);
  const itemId = () => `i${items.length + 1}`;
  const count = (more: Json | undefined) => {
    if (!more) return;
    const [input, output, cacheRead, cacheWrite] = [more.input, more.output, more.cacheRead, more.cacheWrite].map((value) => (typeof value === "number" && value > 0 ? value : 0));
    if (!input && !output && !cacheRead && !cacheWrite) return;
    usage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    usage.input += input!;
    usage.output += output!;
    usage.cacheRead += cacheRead!;
    usage.cacheWrite += cacheWrite!;
  };
  const endTurn = () => {
    if (usage) add({ id: itemId(), at: lastAt, kind: "usage", usage });
    usage = undefined;
  };

  for await (const entry of lines(chat.file)) {
    if (entry.type === "session") {
      createdAt = text(entry.timestamp) ?? "";
      continue;
    }
    if (branch && !branch.has(text(entry.id) ?? "")) continue;
    const at = text(entry.timestamp) ?? lastAt;
    lastAt = at || lastAt;
    if (entry.type === "session_info") {
      title = text(entry.name)?.trim() || title;
      continue;
    }
    if (entry.type === "compaction") {
      add({ id: itemId(), at, kind: "note", text: "The agent summarized the conversation before this point to make room." });
      continue;
    }
    if (entry.type === "custom") {
      const data = record(entry.data);
      const type = entry.customType;
      if (type === "ohmygame-native-session" && text(data?.runtime)) runtime = text(data!.runtime);
      else if (type === "ohmygame-user-prompt" && data?.version === 1) typedNext = text(data.prompt);
      else if (type === "ohmygame-native-usage" && data?.version === 1) count(data);
      else if (type === "ohmygame-native-compaction" && data?.version === 1)
        add({ id: itemId(), at, kind: "note", text: "The agent summarized the conversation before this point to make room." });
      else if (type === "ohmygame-agent-error" && data?.version === 1 && text(record(data.error)?.message))
        add({ id: itemId(), at, kind: "note", text: `The agent stopped with an error: ${clip(text(record(data.error)!.message)!, DETAIL_LENGTH)}` });
      else if (type === "ohmygame-approval" && data?.version === 1 && record(data.item)?.status !== "inProgress") {
        const confirm = approvalOf(record(data.item)!);
        if (confirm) add({ ...confirm, id: itemId(), at });
      } else if (type === "ohmygame-user-input" && data?.version === 1) {
        const asked = questionsOf(record(data.item) ?? {});
        if (asked) add({ ...asked, id: itemId(), at });
      }
      continue;
    }
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    if (!message) continue;
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content.map(record).filter((each): each is Json => !!each) : [];
    if (message.role === "user") {
      endTurn();
      const wire = blocks.filter((block) => block.type === "text").map((block) => text(block.text) ?? "").join("\n");
      const said = typedNext ?? typed(wire);
      typedNext = undefined;
      const images: string[] = [];
      for (const block of blocks) {
        const extension = PICTURE_TYPES[text(block.mimeType) ?? ""];
        if (block.type !== "image" || !extension || !text(block.data)) continue;
        await mkdir(folder, { recursive: true });
        const name = `picture-${++pictures}.${extension}`;
        await writeFile(path.join(folder, name), Buffer.from(text(block.data)!, "base64"));
        images.push(path.join(CHATS_FOLDER, id, "files", name));
      }
      if (!said && !images.length) continue;
      firstWords ||= said;
      add({ id: itemId(), at, kind: "user", text: said, ...(images.length ? { images } : {}) });
    } else if (message.role === "assistant") {
      if (!runtime && text(message.api) === NATIVE_API) runtime = text(message.provider);
      // A coding agent's message carries its latest request's usage, which ohmygame-native-usage already counts.
      if (text(message.api) !== NATIVE_API) count(record(message.usage));
      const said = blocks.filter((block) => block.type === "text").map((block) => text(block.text) ?? "").join("\n\n").trim();
      if (said) add({ id: itemId(), at, kind: "agent", text: said });
      for (const block of blocks.filter((each) => each.type === "toolCall")) {
        const tool = toolItem(itemId(), at, text(block.name) ?? "tool", record(block.arguments) ?? {});
        add(tool);
        if (text(block.id)) tools.set(text(block.id)!, tool);
      }
      if (message.stopReason === "error" && text(message.errorMessage))
        add({ id: itemId(), at, kind: "note", text: `The agent stopped with an error: ${clip(text(message.errorMessage)!, DETAIL_LENGTH)}` });
    } else if (message.role === "toolResult" && message.isError === true) {
      const tool = tools.get(text(message.toolCallId) ?? "");
      if (tool) tool.status = "failed";
    }
  }
  endTurn();

  const agent = AGENTS[runtime ?? ""] ?? "pi";
  const words = (title || firstWords || "Brought over").replace(/\s+/g, " ").trim();
  const meta = createChat(project, {
    id,
    agent,
    title: words.length > TITLE_LENGTH ? `${words.slice(0, TITLE_LENGTH - 1)}…` : words,
    createdAt: createdAt || items[0]?.at || new Date().toISOString(),
    handoff: handoffOf(items, "This chat was brought over from the old OhMyGame app, and you start it without its conversation", "The project's files are as they are now."),
    ...(chat.archived ? { archived: lastAt || createdAt } : {}),
  });
  const noted: ChatItem[] = [
    {
      id: "i0",
      at: meta.createdAt,
      kind: "note",
      text: `Brought over from the old OhMyGame app${runtime && !AGENTS[runtime] ? `, where it was with ${runtime.replace(/-cli$/, "")}; Pi carries on` : ""}.`,
    },
    ...items,
  ];
  for (const item of noted) appendItem(project, id, item);
  return id;
}
